const axios = require("axios");
const prisma = require("../prismaClient");
const crypto = require("crypto");
const { StatusCodes } = require("http-status-codes");
const { calculateCartPrice } = require("../services/calculateCartPrice");
const { sendOrderConfirmationEmail } = require("../services/emailService");
const BadRequestError = require("../errors/BadRequestError");
const NotFoundError = require("../errors/NotFoundError");
const ValidationError = require("../errors/ValidationError");
const ForbiddenError = require("../errors/ForbiddenError");
const { validationResult } = require("express-validator");
const { generateOrderInvoicePDF } = require("../services/invoiceService");

const PAYU_BASE_URL = process.env.PAYU_BASE_URL; // Use 'https://secure.payu.in' for production
const MERCHANT_KEY = process.env.MERCHANT_KEY;
const MERCHANT_SALT = process.env.MERCHANT_SALT;

const { cartItems } = prisma;

const createPaymentHash = (params) => {
  // const hashString = `${MERCHANT_KEY}|${params.txnid}|${params.amount}|${params.productinfo}|${params.firstname}|${params.email}|${params.udf1}|${params.udf2}|${params.udf3}|${params.udf4}|${params.udf5}|${MERCHANT_SALT}`;
  const hashString = `${MERCHANT_KEY}|${params.txnid}|${params.amount}|${params.productinfo}|${params.firstname}|${params.email}|||||||||||${MERCHANT_SALT}`;
  return crypto.createHash("sha512").update(hashString).digest("hex");
};

const verifyPaymentHash = (params, status) => {
  // const hashString = `${MERCHANT_SALT}|${status}|${params.udf5}|${params.udf4}|${params.udf3}|${params.udf2}|${params.udf1}|${params.email}|${params.firstname}|${params.productinfo}|${params.amount}|${params.txnid}|${MERCHANT_KEY}`;
  const hashString = `${MERCHANT_SALT}|${status}|||||||||||${params.email}|${params.firstname}|${params.productinfo}|${params.amount}|${params.txnid}|${MERCHANT_KEY}`;
  return crypto.createHash("sha512").update(hashString).digest("hex");
};

async function createUserOrder(db, {
  payment_method, address_id, customer_id, cart_id, status,
}) {
  const [cart, address] = await Promise.all([
    db.cart.findFirst({
      where: { cart_id, customer_id, status: "active" },
      include: { cart_items: { include: { product: true } } },
    }),
    db.customerAddress.findFirst({ where: { address_id, customer_id } }),
  ]);

  if (!cart?.cart_items.length) throw new BadRequestError("Cart is empty or unavailable");
  if (!address) throw new BadRequestError("Delivery address is unavailable");

  return db.order.create({
    data: {
      payment_method,
      order_amount: calculateCartPrice(cart.cart_items).toFixed(2),
      status,
      customer_id,
      address_id,
      order_items: {
        create: cart.cart_items.map((item) => ({
          product_id: item.product_id,
          quantity: item.quantity,
          total_amount: item.total_amount,
        })),
      },
    },
  });
}

async function clearCheckoutCart(db, cart_id, customer_id) {
  await db.cartItem.deleteMany({ where: { cart_id, cart: { customer_id } } });
  return db.cart.deleteMany({ where: { cart_id, customer_id } });
}

async function notifyOrderConfirmation(orderId, email, name) {
  try {
    const order = await prisma.order.findUnique({
      where: { order_id: orderId },
      include: {
        customer: true,
        address: true,
        order_items: { include: { product: true } },
      },
    });
    if (!order) return;

    await sendOrderConfirmationEmail({
      toEmail: email || order.customer.email,
      customerName: name || order.address.full_name || order.customer.username,
      order,
      orderItems: order.order_items,
      address: order.address,
      paymentMethod: order.payment_method,
      orderUrl: `${process.env.CLIENT_URL || "https://wondrmart.vercel.app"}/user/${order.customer_id}/orders/${orderId}`,
    });
  } catch (error) {
    console.error("Error sending order confirmation email:", error);
  }
}

const cashTransaction = async (req, res, next) => {
  const { cart_id, address_id, payment_method } = req.body;
  const { id: customer_id } = req.user;

  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    const result = errors.formatWith(({ msg, param }) => {
      return { message: msg, property: param };
    });
    throw new ValidationError("Incorrect data", result.array());
  }

  if (payment_method !== "cash") {
    throw new BadRequestError("Invalid payment method");
  }

  try {
    const orderId = await prisma.$transaction(async (tx) => {
      const order = await createUserOrder(tx, {
        payment_method, address_id, customer_id, cart_id, status: "processing",
      });
      const removed = await clearCheckoutCart(tx, cart_id, customer_id);
      if (removed.count !== 1) throw new BadRequestError("Cart is unavailable");
      return order.order_id;
    });
    void notifyOrderConfirmation(orderId);

    return res.status(StatusCodes.OK).json({
      message: "Order placed successfully",
      sendTo: `order/${orderId}`,
    });
  } catch (error) {
    console.error("Error while placing cash order:", error);
    next(error);
  }
};

const initiatePayment = async (req, res, next) => {
  const {
    cart_id,
    address_id,
    shipping_name,
    shipping_phone,
    shipping_email,
    payment_method,
  } = req.body;
  try {
    const { id: customer_id } = req.user;

    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      const result = errors.formatWith(({ msg, param }) => {
        return { message: msg, property: param };
      });
      throw new ValidationError("Incorrect data", result.array());
    }

    if (payment_method !== "card") {
      throw new BadRequestError("Invalid payment method");
    }

    const order = await createUserOrder(prisma, {
      payment_method, address_id, customer_id, cart_id, status: "pending",
    });
    const txnid = Date.now();
    const params = {
      key: MERCHANT_KEY,
      txnid: txnid,
      amount: order.order_amount.toFixed(2),
      productinfo: `${order.order_id},${cart_id}`,
      firstname: shipping_name,
      email: shipping_email,
      phone: shipping_phone,
      surl: process.env.SURL, // Success URL
      furl: process.env.FURL, // Failure URL
      hash: "",
    };
    params.hash = createPaymentHash(params);
    try {
      const response = await axios.post(`${PAYU_BASE_URL}/_payment`, params, {
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
      });
      res
        .status(StatusCodes.OK)
        .json({ redirectUrl: response.request.res.responseUrl });
    } catch (error) {
      throw new Error("Error while processing payment", error);
    }
  } catch (error) {
    next(error);
  }
};

const handlePaymentResponse = async (req, res) => {
  const { txnid, amount, productinfo, firstname, email, status, hash } =
    req.body;
  const params = { txnid, amount, productinfo, firstname, email };
  const generatedHash = verifyPaymentHash(params, status);
  const infoParts = productinfo ? productinfo.trim().split(/[\s,]+/) : [];
  const orderId = infoParts[0] || "";
  const cartId = infoParts[1] || "";

  if (generatedHash !== hash) {
    throw new ValidationError("Invalid payment hash", [
      { message: "Invalid payment hash", property: "hash" },
    ]);
  }

  if (!["success", "failure"].includes(status)) {
    throw new BadRequestError("Unexpected payment status");
  }

  const succeeded = status === "success";
  const changed = await prisma.$transaction(async (tx) => {
    const order = await tx.order.findUnique({ where: { order_id: orderId } });
    if (!order) throw new NotFoundError("Order not found");
    if (
      order.payment_method !== "card" ||
      !/^\d+(?:\.\d{1,2})?$/.test(amount) ||
      !order.order_amount.equals(amount)
    ) {
      throw new BadRequestError("Payment does not match the order");
    }

    const result = await tx.order.updateMany({
      where: { order_id: orderId, status: "pending" },
      data: { status: succeeded ? "processing" : "cancelled" },
    });
    if (result.count && succeeded && cartId) {
      await clearCheckoutCart(tx, cartId, order.customer_id);
    }

    return result.count === 1;
  });

  if (changed && succeeded) void notifyOrderConfirmation(orderId, email, firstname);
  return res.redirect(`${process.env.CLIENT_URL}/order/${orderId}`);
};

const validateUserOrder = async (req, res, next) => {
  const { orderId } = req.params;
  const { id: customer_id } = req.user;

  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    const result = errors.formatWith(({ msg, param }) => {
      return { message: msg, property: param };
    });
    throw new ValidationError("Incorrect data", result.array());
  }

  try {
    const order = await prisma.order.findUnique({
      where: {
        order_id: orderId,
      },
      include: {
        customer: {
          select: {
            email: true,
            username: true,
          },
        },
        address: true,
        order_items: {
          include: {
            product: true,
          },
        },
      },
    });

    if (!order) {
      throw new NotFoundError(`Order with id ${orderId} not found`);
    }

    if (order.customer_id !== customer_id) {
      throw new ForbiddenError("You are not authorized to view this order");
    }
    return res.status(StatusCodes.OK).json(order);
  } catch (error) {
    next(error);
  }
};

const processRefund = async (txnId, amount) => {
  // Refund the amount using the payu payment gateway API

  const params = {
    key: MERCHANT_KEY,
    command: "refund",
    var1: txnId,
    var2: amount,
    hash: "",
  };
  params.hash = createPaymentHash(params);

  try {
    const response = await axios.post(`${PAYU_BASE_URL}/_payment`, params, {
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
    });
    return response.data;
  } catch (error) {
    console.error("Error while processing refund", error);
  }
};

const getOrders = async (req, res, next) => {
  const { id } = req.user;
  const { userId } = req.params;
  console.log("USER ID IN ORDER CONTROLLER 🤣🤣🤣", id, userId);
  try {
    if (userId !== id) {
      throw new ForbiddenError("You are not authorized to continue");
    }
    const customer = await prisma.customer.findUnique({
      where: {
        customer_id: id,
      },
      include: {
        orders: {
          orderBy: {
            createdAt: "desc",
          },
          include: {
            order_items: {
              include: {
                product: true,
              },
            },
            address: {
              include: {
                customer: true,
              },
            },
          },
        },
      },
    });

    if (!customer) {
      throw new NotFoundError(`Customer with id ${id} not found`);
    }
    console.log("CUSTOMER ORDERS 🤣🤣🤣🤣", customer.orders);
    return res.status(StatusCodes.OK).send(customer.orders || []);
  } catch (error) {
    next(error);
  }
};

const getOrder = async (req, res, next) => {
  const { orderId } = req.params;
  console.log('get order')
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    const result = errors.formatWith(({ msg, param }) => {
      return { message: msg, property: param };
    });
    throw new ValidationError("Incorrect data", result.array());
  }

  try {
    const orderDetail = await prisma.order.findUnique({
      where: {
        order_id: orderId,
      },
      include: {
        order_items: {
          include: {
            product: true,
          },
        },
        address: {
          include: {
            customer: true,
          },
        },
      },
    });
    if (!orderDetail) {
      throw new NotFoundError(`Order with id ${orderId} not found`);
    }
    return res.status(StatusCodes.OK).send(orderDetail);
  } catch (error) {
    next(error);
  }
};

const getOrdersCount = async (req, res, next) => {
  const { id: customer_id } = req.user;

  try {
    const count = await prisma.order.count({
      where: {
        customer_id,
      },
    });
    return res.status(StatusCodes.OK).send(count.toString());
  } catch (error) {
    next(error);
  }
};

const downloadInvoice = async (req, res, next) => {
  const { orderId } = req.params;
  const { id: customer_id } = req.user;

  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    const result = errors.formatWith(({ msg, param }) => {
      return { message: msg, property: param };
    });
    throw new ValidationError("Incorrect data", result.array());
  }

  try {
    const order = await prisma.order.findUnique({
      where: {
        order_id: orderId,
      },
      include: {
        customer: true,
        address: true,
        order_items: {
          include: {
            product: true,
          },
        },
      },
    });

    if (!order) {
      throw new NotFoundError(`Order with id ${orderId} not found`);
    }

    if (order.customer_id !== customer_id) {
      throw new ForbiddenError("You are not authorized to view this invoice");
    }

    res.setHeader("Content-Type", "application/pdf");
    res.setHeader(
      "Content-Disposition",
      `inline; filename="invoice-${orderId}.pdf"`
    );

    await generateOrderInvoicePDF(order, res);
  } catch (error) {
    next(error);
  }
};

module.exports = {
  getOrder,
  getOrders,
  getOrdersCount,
  initiatePayment,
  handlePaymentResponse,
  cashTransaction,
  validateUserOrder,
  downloadInvoice,
};
