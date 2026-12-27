const NotFoundError = require("../errors/NotFoundError");
const { calculateCartPrice } = require("./calculateCartPrice");

// Lock a stable row even when no cart exists yet.
async function lockCustomerCart(tx, customerId) {
  const rows = await tx.$queryRaw`SELECT "customer_id" FROM "customer" WHERE "customer_id" = ${customerId} FOR UPDATE`;
  if (!rows.length) throw new NotFoundError("Customer not found");
}

async function bumpCartVersion(tx, customerId) {
  await tx.customer.update({
    where: { customer_id: customerId },
    data: { cart_version: { increment: 1 } },
  });
}

// Called under the customer's cart lock, using the immutable order snapshot.
async function deductPurchasedItems(tx, cartId, customerId, orderItems) {
  const cart = await tx.cart.findFirst({
    where: { cart_id: cartId, customer_id: customerId, status: "active" },
    include: { cart_items: { include: { product: { select: { price: true } } } } },
  });
  if (!cart) return;

  for (const item of cart.cart_items) {
    const purchased = orderItems.reduce((sum, orderItem) => {
      const matches = orderItem.source_cart_item_id
        ? orderItem.source_cart_item_id === item.cart_item_id
        : orderItem.product_id === item.product_id;
      return matches ? sum + orderItem.quantity : sum;
    }, 0);
    if (purchased <= 0) continue;
    const remaining = Math.max(0, Number(item.quantity || 0) - purchased);
    if (!remaining) {
      await tx.cartItem.delete({ where: { cart_item_id: item.cart_item_id } });
    } else {
      await tx.cartItem.update({
        where: { cart_item_id: item.cart_item_id },
        data: { quantity: remaining, total_amount: item.product.price.mul(remaining) },
      });
    }
  }
  await bumpCartVersion(tx, customerId);
}

function pendingPayment(customerId) {
  return { customer_id: customerId, payment_method: "card", status: "pending" };
}

async function readCartSnapshot(db, customerId) {
  const customer = await db.customer.findUnique({
    where: { customer_id: customerId },
    select: {
      cart_version: true,
      orders: {
        where: pendingPayment(customerId),
        select: { order_id: true, order_amount: true, createdAt: true, cod_review_requested_at: true },
        orderBy: [{ createdAt: "asc" }, { order_id: "asc" }],
        take: 1,
      },
      cart: {
        include: {
          cart_items: {
            orderBy: { cart_item_id: "asc" },
            include: {
              product: {
                select: { product_id: true, name: true, price: true, image_url: true },
              },
            },
          },
        },
      },
    },
  });
  if (!customer) throw new NotFoundError("Customer not found");
  const cart = customer.cart?.status === "active" ? customer.cart : null;
  const items = cart?.cart_items || [];
  const pending = customer.orders[0];
  return {
    pending_payment: pending ? {
      order_id: pending.order_id, amount: pending.order_amount.toFixed(2),
      created_at: pending.createdAt, under_review: !!pending.cod_review_requested_at,
    } : null,
    ...(cart || { cart_id: "", customer_id: customerId, status: "active" }),
    cart_items: items,
    version: customer.cart_version,
    item_count: new Set(items.map(item => item.product_id)).size,
    total_quantity: items.reduce((sum, item) => sum + Number(item.quantity || 0), 0),
    subtotal: calculateCartPrice(items).toFixed(2),
  };
}

module.exports = { lockCustomerCart, bumpCartVersion, readCartSnapshot, deductPurchasedItems, pendingPayment };
