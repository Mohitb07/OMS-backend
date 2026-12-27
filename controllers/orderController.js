const axios = require("axios");
const prisma = require("../prismaClient");
const crypto = require("crypto");
const { StatusCodes } = require("http-status-codes");
const { calculateCartPrice } = require("../services/calculateCartPrice");
const { lockCustomerCart, deductPurchasedItems, bumpCartVersion, pendingPayment } = require("../services/cartService");
const { sendOrderConfirmationEmail } = require("../services/emailService");
const BadRequestError = require("../errors/BadRequestError");
const CartChangedError = require("../errors/CartChangedError");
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

async function loadCheckout(db, customer_id, { cart_id, cart_version, address_id }) {
  const customer = await db.customer.findUnique({
    where: { customer_id }, select: { cart_version: true },
  });
  if (customer?.cart_version !== Number(cart_version)) throw new CartChangedError();
  const [cart, address] = await Promise.all([
    db.cart.findFirst({
      where: { cart_id, customer_id, status: "active" },
      include: { cart_items: { include: { product: true } } },
    }),
    db.customerAddress.findFirst({ where: { address_id, customer_id } }),
  ]);
  if (!cart?.cart_items.length) throw new BadRequestError("Cart is empty or unavailable");
  if (!address) throw new BadRequestError("Delivery address is unavailable");
  return { items: cart.cart_items, address, amount: calculateCartPrice(cart.cart_items).toFixed(2) };
}

function sameSnapshot(order, body) {
  return order.checkout_cart_id === body.cart_id &&
    order.checkout_cart_version === Number(body.cart_version) &&
    order.address_id === body.address_id;
}

async function checkout(customerId, body) {
  const { cart_id, address_id, payment_method, checkout_key } = body;
  const cash = payment_method === "cash";
  // Recheck under the same lock after verification. Never wait for PayU inside a transaction.
  for (let pass = 0; pass < 2; pass++) {
    const result = await prisma.$transaction(async tx => {
      await lockCustomerCart(tx, customerId);
      const existing = await tx.order.findUnique({
        where: { customer_id_checkout_key: { customer_id: customerId, checkout_key } },
      });
      if (existing) {
        if (!sameSnapshot(existing, body) || existing.payment_method !== payment_method) {
          throw new BadRequestError("Checkout key was already used for different details");
        }
        if (existing.status !== "pending") return { order: existing, created: false };
      }

      const pending = await tx.order.findFirst({
        where: pendingPayment(customerId),
        orderBy: [{ createdAt: "asc" }, { order_id: "asc" }],
      });
      if (pending) return { pending };
      if (existing) return { conflict: existing };
      const snapshot = await loadCheckout(tx, customerId, body);
      const order = await tx.order.create({
        data: {
          payment_method, address_id, customer_id: customerId, checkout_key,
          order_amount: snapshot.amount,
          status: cash ? "processing" : "pending",
          checkout_cart_id: cart_id,
          checkout_cart_version: Number(body.cart_version),
          payu_txnid: cash ? null : crypto.randomBytes(12).toString("hex"),
          order_items: {
            create: snapshot.items.map(item => ({
              product_id: item.product_id,
              source_cart_item_id: item.cart_item_id,
              quantity: item.quantity,
              total_amount: item.product.price.mul(item.quantity),
            })),
          },
        },
        include: { order_items: true },
      });
      if (cash) await deductPurchasedItems(tx, cart_id, customerId, order.order_items);
      else await bumpCartVersion(tx, customerId);
      return { order, created: true };
    }, { isolationLevel: "ReadCommitted" });

    if (!result.pending) return result;
    const resolved = await reconcilePayment(result.pending);
    if (!cash && resolved.payu_txnid && resolved.checkout_key === checkout_key &&
        sameSnapshot(resolved, body)) return { order: resolved, created: false };
    if (resolved.status === "cancelled") {
      // Failure increments the version once. Any intervening edit must still fail validation.
      if (pass === 0) {
        body = { ...body, cart_version: Number(body.cart_version) + 1 };
        continue;
      }
      throw new CartChangedError();
    }
    return { conflict: resolved };
  }
}

function paymentConflict(res, order) {
  const pending = order.status === "pending";
  const message = !pending
    ? "The earlier payment was confirmed. Review your updated cart before ordering again."
    : order.payu_txnid
      ? "Your cart is locked until the earlier online payment is resolved."
      : "An earlier order for these items has no saved payment reference. Contact support with the order number.";
  return res.status(StatusCodes.CONFLICT).json({
    code: pending ? "PAYMENT_PENDING" : "PAYMENT_RESOLVED",
    orderId: order.order_id,
    errors: [{ message }],
  });
}

function checkoutResult(order) {
  return { sendTo: `order/${order.order_id}`, status: order.status,
    ...(order.status === "pending" ? { orderId: order.order_id } : {}),
  };
}

async function reconcilePayment(order) {
  if (order.status !== "pending" || !order.payu_txnid) return order;
  const txnid = order.payu_txnid;
  const command = "verify_payment";
  const hash = crypto.createHash("sha512").update(`${MERCHANT_KEY}|${command}|${txnid}|${MERCHANT_SALT}`).digest("hex");
  let details;
  try {
    const base = new URL(PAYU_BASE_URL);
    const endpoint = base.hostname === "test.payu.in"
      ? "https://test.payu.in/merchant/postservice?form=2"
      : "https://info.payu.in/merchant/postservice.php?form=2";
    const response = await axios.post(endpoint, new URLSearchParams({
      key: MERCHANT_KEY, command, var1: txnid, hash,
    }).toString(), { headers: { "Content-Type": "application/x-www-form-urlencoded" }, timeout: 10000 });
    details = response.data?.transaction_details?.[txnid];
  } catch {
    return order;
  }
  const amount = String(details?.transaction_amount ?? details?.amt ?? "");
  if (!details || String(details.txnid) !== txnid || !/^\d+(?:\.\d{1,2})?$/.test(amount) || !order.order_amount.equals(amount)) return order;
  const status = String(details.status).toLowerCase();
  const gatewayState = String(details.unmappedstatus).toLowerCase();
  const success = status === "success" && gatewayState === "captured";
  // PayU classifies an abandoned checkout (bounced) as a failure.
  // A missing bank response (dropped) is still uncertain.
  const failure = status === "failure" && ["failed", "usercancelled", "bounced"].includes(gatewayState);
  if (!success && !failure) return order;
  await finishPayment(order, success);
  return prisma.order.findUniqueOrThrow({ where: { order_id: order.order_id } });
}

async function finishPayment(order, success, review) {
  const changed = await prisma.$transaction(async tx => {
    await lockCustomerCart(tx, order.customer_id);
    const result = await tx.order.updateMany({
      where: { order_id: order.order_id, status: "pending", payment_method: "card",
        payu_txnid: order.payu_txnid, ...(review && { cod_review_requested_at: { not: null } }) },
      data: { status: success ? "processing" : "cancelled", payment_next_check_at: null, cod_review_requested_at: null },
    });
    if (result.count && success) {
      await deductOnlinePurchase(tx, order, order.checkout_cart_id);
    }
    if (result.count && !success) await bumpCartVersion(tx, order.customer_id);
    if (result.count && review) {
      await tx.paymentReview.create({ data: {
        order_id: order.order_id, admin_id: review.adminId, reference: review.reference, paid: success,
      } });
    }
    return result.count;
  }, { isolationLevel: "ReadCommitted" });
  if (changed && success) void notifyOrderConfirmation(order.order_id);
  return changed;
}

function resolveReviewedPayment(order, success, adminId, reference) {
  return finishPayment(order, success, { adminId, reference });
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

// Verification and callbacks can both read the order before the COD transaction commits.
async function deductOnlinePurchase(tx, order, cartId) {
  const current = await tx.order.findUniqueOrThrow({
    where: { order_id: order.order_id }, select: { separate_cod_order_id: true },
  });
  if (current.separate_cod_order_id || !cartId) return bumpCartVersion(tx, order.customer_id);
  const items = order.order_items ?? await tx.orderItem.findMany({ where: { order_id: order.order_id } });
  await deductPurchasedItems(tx, cartId, order.customer_id, items);
}

const cashTransaction = async (req, res, next) => {
  const { payment_method } = req.body;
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
    const result = await checkout(customer_id, req.body);
    if (result.conflict) return paymentConflict(res, result.conflict);
    if (result.created) void notifyOrderConfirmation(result.order.order_id);
    const response = checkoutResult(result.order);
    if (result.order.payment_method === "card") response.paymentMethod = "card";
    return res.status(StatusCodes.OK).json(response);
  } catch (error) {
    console.error("Error while placing cash order:", error);
    next(error);
  }
};

const initiatePayment = async (req, res, next) => {
  const {
    cart_id,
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

    const endpoint = new URL("/_payment", PAYU_BASE_URL);
    if (!MERCHANT_KEY || !MERCHANT_SALT || !process.env.SURL || !process.env.FURL ||
        !["https://secure.payu.in", "https://test.payu.in"].includes(endpoint.origin)) {
      throw new Error("Invalid PayU checkout configuration");
    }
    const result = await checkout(customer_id, req.body);
    if (result.conflict) return paymentConflict(res, result.conflict);
    const { order, created } = result;
    if (order.status !== "pending" || !order.payu_txnid) return res.json(checkoutResult(order));
    const txnid = order.payu_txnid;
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
    // Post directly from the browser. A lost response can be retried with the same txnid.
    return res.json({
      ...checkoutResult(order), reused: !created,
      payu: { url: endpoint.href, fields: params },
    });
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

  if (!["success", "failure", "pending"].includes(status)) {
    throw new BadRequestError("Unexpected payment status");
  }

  const succeeded = status === "success";
  const changed = await prisma.$transaction(async (tx) => {
    const order = await tx.order.findUnique({ where: { order_id: orderId }, include: { order_items: true } });
    if (!order) throw new NotFoundError("Order not found");
    if (
      order.payment_method !== "card" ||
      (order.payu_txnid && (order.payu_txnid !== txnid || order.checkout_cart_id !== cartId)) ||
      !/^\d+(?:\.\d{1,2})?$/.test(amount) ||
      !order.order_amount.equals(amount)
    ) {
      throw new BadRequestError("Payment does not match the order");
    }

    if (status === "pending") return false;
    // A failure callback alone is not sufficient to allow another charge.
    if (status === "failure" && order.payu_txnid) return false;
    await lockCustomerCart(tx, order.customer_id);
    const result = await tx.order.updateMany({
      where: { order_id: orderId, status: "pending" },
      data: { status: succeeded ? "processing" : "cancelled", payment_next_check_at: null, cod_review_requested_at: null },
    });
    if (result.count && succeeded && cartId) {
      await deductOnlinePurchase(tx, order, cartId);
    }

    if (result.count && (!succeeded || !cartId)) await bumpCartVersion(tx, order.customer_id);
    return result.count === 1;
  }, { isolationLevel: "ReadCommitted" });

  if (changed && succeeded) void notifyOrderConfirmation(orderId, email, firstname);
  if (status !== "success") {
    const order = await prisma.order.findUnique({ where: { order_id: orderId } });
    if (order) await reconcilePayment(order);
  }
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
    let order = await prisma.order.findUnique({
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
    if (order.status === "pending" && order.payu_txnid) {
      const resolved = await reconcilePayment(order);
      order = { ...order, status: resolved.status, cod_review_requested_at: resolved.cod_review_requested_at };
    }
    // Gateway checkout URLs and internal idempotency metadata are not order-detail data.
    const { payu_redirect_url, checkout_key, ...publicOrder } = order;
    return res.status(StatusCodes.OK).json({
      ...publicOrder,
      under_review: !!order.cod_review_requested_at,
      payment_reference_available: Boolean(order.payu_txnid),
    });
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
    return res.status(StatusCodes.OK).send((customer.orders || []).map(({ payu_redirect_url, checkout_key, ...order }) => order));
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
    if (orderDetail.customer_id !== req.user.id) {
      throw new ForbiddenError("You are not authorized to view this order");
    }
    const { payu_redirect_url, checkout_key, ...publicOrder } = orderDetail;
    return res.status(StatusCodes.OK).send(publicOrder);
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
  reconcilePayment,
  resolveReviewedPayment,
  getOrder,
  getOrders,
  getOrdersCount,
  initiatePayment,
  handlePaymentResponse,
  cashTransaction,
  validateUserOrder,
  downloadInvoice,
};
