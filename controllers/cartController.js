const { StatusCodes } = require("http-status-codes");
const prisma = require("../prismaClient");
const NotFoundError = require("../errors/NotFoundError");
const BadRequestError = require("../errors/BadRequestError");
const PaymentPendingError = require("../errors/PaymentPendingError");
const ValidationError = require("../errors/ValidationError");
const { validationResult } = require("express-validator");
const { lockCustomerCart, bumpCartVersion, readCartSnapshot, pendingPayment } = require("../services/cartService");

function validate(req) {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    throw new ValidationError("Incorrect data", errors.formatWith(({ msg, param }) => ({
      message: msg, property: param,
    })).array());
  }
}

async function mutateCart(customerId, mutate) {
  return prisma.$transaction(async tx => {
    await lockCustomerCart(tx, customerId);
    if (await tx.order.findFirst({ where: pendingPayment(customerId), select: { order_id: true } })) {
      throw new PaymentPendingError();
    }
    await mutate(tx);
    await bumpCartVersion(tx, customerId);
    return readCartSnapshot(tx, customerId);
  }, { isolationLevel: "ReadCommitted" });
}

function sendCart(res, status, cart) {
  res.set("Cache-Control", "private, no-store");
  return res.status(status).json(cart);
}

const getCart = async (req, res, next) => {
  try {
    // Prisma can use multiple SQL statements for nested relations.
    const cart = await prisma.$transaction(
      tx => readCartSnapshot(tx, req.user.id),
      { isolationLevel: "RepeatableRead" },
    );
    return sendCart(res, StatusCodes.OK, cart);
  } catch (error) {
    next(error);
  }
};

const addToCart = async (req, res, next) => {
  try {
    validate(req);
    const customer_id = req.user.id;
    const { product_id } = req.body;
    const snapshot = await mutateCart(customer_id, async tx => {
      const product = await tx.product.findUnique({ where: { product_id } });
      if (!product) throw new NotFoundError("Product not found");

      let cart = await tx.cart.findUnique({ where: { customer_id } });
      if (!cart) {
        cart = await tx.cart.create({ data: { customer_id, status: "active" } });
      }
      if (cart.status !== "active") throw new BadRequestError("Cart is unavailable");

      const existing = await tx.cartItem.findFirst({ where: { cart_id: cart.cart_id, product_id } });
      const quantity = (existing?.quantity || 0) + 1;
      if (quantity > 4) throw new BadRequestError("You can only add up to 4 items");
      const data = { quantity, total_amount: product.price.mul(quantity) };
      if (existing) {
        await tx.cartItem.update({ where: { cart_item_id: existing.cart_item_id }, data });
      } else {
        await tx.cartItem.create({ data: { ...data, cart_id: cart.cart_id, product_id } });
      }
    });
    return sendCart(res, StatusCodes.CREATED, snapshot);
  } catch (error) {
    next(error);
  }
};

async function removeItem(tx, item) {
  await tx.cartItem.delete({ where: { cart_item_id: item.cart_item_id } });
}

const updateCartQuantity = async (req, res, next) => {
  try {
    validate(req);
    const { quantity, product_id, cart_id } = req.body;
    const customer_id = req.user.id;
    const snapshot = await mutateCart(customer_id, async tx => {
      const item = await tx.cartItem.findFirst({
        where: { cart_id, product_id, cart: { customer_id, status: "active" } },
        include: { product: true },
      });
      if (!item) throw new NotFoundError("Cart item not found");
      const nextQuantity = Number(quantity);
      if (nextQuantity === 0) return removeItem(tx, item);
      await tx.cartItem.update({
        where: { cart_item_id: item.cart_item_id },
        data: {
          quantity: nextQuantity,
          total_amount: item.product.price.mul(nextQuantity),
        },
      });
    });
    return sendCart(res, StatusCodes.OK, snapshot);
  } catch (error) {
    next(error);
  }
};

const deleteCartItem = async (req, res, next) => {
  try {
    validate(req);
    const { cart_item_id, cart_id } = req.body;
    const customer_id = req.user.id;
    const snapshot = await mutateCart(customer_id, async tx => {
      const item = await tx.cartItem.findFirst({
        where: { cart_item_id, cart_id, cart: { customer_id, status: "active" } },
      });
      if (!item) throw new NotFoundError("Cart item not found");
      await removeItem(tx, item);
    });
    return sendCart(res, StatusCodes.OK, snapshot);
  } catch (error) {
    next(error);
  }
};

module.exports = { getCart, addToCart, updateCartQuantity, deleteCartItem };
