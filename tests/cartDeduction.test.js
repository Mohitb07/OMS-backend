const { test } = require("node:test");
const assert = require("node:assert/strict");
const { Prisma } = require("@prisma/client");
const { deductPurchasedItems } = require("../services/cartService");

function fixture(items, cartExists = true) {
  const cart = new Map(items.map(([id, product, quantity]) => [id, {
    cart_item_id: id,
    product_id: product,
    quantity,
    product: { price: new Prisma.Decimal("12.50") },
  }]));
  let version = 7;
  const tx = {
    cart: {
      findFirst: async ({ where }) => {
        assert.deepEqual(where, { cart_id: "cart", customer_id: "customer", status: "active" });
        return cartExists ? { cart_items: [...cart.values()] } : null;
      },
    },
    cartItem: {
      delete: async ({ where }) => cart.delete(where.cart_item_id),
      update: async ({ where, data }) => {
        Object.assign(cart.get(where.cart_item_id), data);
      },
    },
    customer: {
      update: async ({ where, data }) => {
        assert.equal(where.customer_id, "customer");
        version += data.cart_version.increment;
      },
    },
  };
  return { tx, cart, version: () => version };
}

test("purchase reduces the original line but preserves new products", async () => {
  const state = fixture([["phone-line", "phone", 3], ["headphones-line", "headphones", 1]]);
  await deductPurchasedItems(state.tx, "cart", "customer", [
    { source_cart_item_id: "phone-line", product_id: "phone", quantity: 2 },
  ]);
  assert.equal(state.cart.get("phone-line").quantity, 1);
  assert.equal(state.cart.get("phone-line").total_amount.toFixed(2), "12.50");
  assert.equal(state.cart.get("headphones-line").quantity, 1);
  assert.equal(state.version(), 8);
});

test("purchase does not deduct from a removed and re-added product", async () => {
  const state = fixture([["replacement", "phone", 2]]);
  await deductPurchasedItems(state.tx, "cart", "customer", [
    { source_cart_item_id: "old-line", product_id: "phone", quantity: 1 },
  ]);
  assert.equal(state.cart.get("replacement").quantity, 2);
  assert.equal(state.version(), 8);
});

test("checkout removes a depleted line without deleting the cart", async () => {
  const state = fixture([["line", "phone", 1]]);
  await deductPurchasedItems(state.tx, "cart", "customer", [
    { source_cart_item_id: "line", product_id: "phone", quantity: 3 },
  ]);
  assert.equal(state.cart.size, 0);
  assert.equal(state.version(), 8);
});

test("existing pending orders without a source line use product matching", async () => {
  const state = fixture([["line", "phone", 2], ["other", "other", 1]]);
  await deductPurchasedItems(state.tx, "cart", "customer", [
    { product_id: "phone", quantity: 1 },
  ]);
  assert.equal(state.cart.get("line").quantity, 1);
  assert.equal(state.cart.get("other").quantity, 1);
});

test("a legacy checkout referencing a deleted cart leaves the new cart alone", async () => {
  const state = fixture([["new", "phone", 2]], false);
  await deductPurchasedItems(state.tx, "cart", "customer", [
    { product_id: "phone", quantity: 1 },
  ]);
  assert.equal(state.cart.size, 1);
  assert.equal(state.version(), 7);
});
