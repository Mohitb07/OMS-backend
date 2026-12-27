const { test } = require("node:test");
const assert = require("node:assert/strict");
const prisma = require("../prismaClient");
const axios = require("axios");
const { Prisma } = require("@prisma/client");
process.env.MERCHANT_KEY = "test-key";
process.env.SURL = "https://example.test/payu/success";
process.env.FURL = "https://example.test/payu/failure";
process.env.MERCHANT_SALT = "test-salt";
process.env.PAYU_BASE_URL = "https://test.payu.in";
const { initiatePayment, cashTransaction, reconcilePayment } = require("../controllers/orderController");

const order = {
  createdAt: new Date("2026-12-01"),
  order_items: [{ product_id: "phone", source_cart_item_id: "line", quantity: 1, total_amount: new Prisma.Decimal("50.00") }],
  order_id: "existing", customer_id: "customer", checkout_key: "key",
  checkout_cart_id: "cart", checkout_cart_version: 2, address_id: "address",
  payment_method: "card", status: "pending", payu_txnid: "original-txn",
  payu_redirect_url: null, order_amount: new Prisma.Decimal("50.00"),
};
const body = {
  checkout_key: "key", cart_id: "cart", cart_version: 2, address_id: "address",
  payment_method: "card", shipping_name: "Test", shipping_email: "test@example.com", shipping_phone: "9999999999",
};

function response() {
  return { status(code) { this.code = code; return this; }, json(value) { this.body = value; return this; } };
}

function snapshot(product = "phone") {
  return {
    customer: { findUnique: async () => ({ cart_version: 2 }), update: async () => ({}) },
    cart: { findFirst: async () => ({ cart_items: [{
      cart_item_id: "line", product_id: product, quantity: 1, product: { price: new Prisma.Decimal("50.00") },
    }] }) },
    customerAddress: { findFirst: async () => ({ updatedAt: new Date("2026-11-01") }) },
  };
}

test("a lost first response replays the same signed form without creating another order", async () => {
  const transaction = prisma.$transaction;
  const post = axios.post;
  let saved, creates = 0;
  prisma.$transaction = async callback => callback({
    ...snapshot(),
    $queryRaw: async () => [{ customer_id: "customer" }],
    order: {
      findUnique: async () => saved,
      findFirst: async () => saved,
      create: async ({ data }) => {
        creates++;
        saved = { ...data, createdAt: order.createdAt, order_id: "new-online",
          order_amount: new Prisma.Decimal(data.order_amount), order_items: data.order_items.create };
        return saved;
      },
    },
  });
  axios.post = async () => { throw Error("verification unavailable"); };
  try {
    const submit = async () => {
      const res = response();
      await initiatePayment({ user: { id: "customer" }, body }, res, err => { throw err; });
      return res.body;
    };
    const first = await submit();
    assert.equal(first.payu.fields.txnid, saved.payu_txnid);
    assert.ok(saved.payu_txnid);
    assert.equal(first.payu.fields.surl, process.env.SURL);
    assert.equal(first.payu.fields.furl, process.env.FURL);
    assert.equal(first.payu.fields.amount, "50.00");
    assert.deepEqual((await submit()).payu, first.payu);
    assert.equal(creates, 1);
  } finally {
    prisma.$transaction = transaction;
    axios.post = post;
  }
});

test("retries and other tabs reuse one gateway transaction ID", async () => {
  const transaction = prisma.$transaction;
  const post = axios.post;
  let creates = 0;
  let collections = 0;
  prisma.$transaction = async (callback) => callback({
    ...snapshot(),
    $queryRaw: async () => [{ customer_id: "customer" }],
    order: {
      findUnique: async ({ where }) => where.customer_id_checkout_key.checkout_key === "key" ? order : null,
      findFirst: async () => order,
      create: async () => { creates++; throw Error("unexpected duplicate order"); },
    },
  });
  axios.post = async (url) => {
    if (url.includes("/_payment")) collections++;
    throw Error("network unavailable");
  };
  try {
    for (const [handler, requestBody] of [
      [initiatePayment, body],
    ]) {
      const res = response();
      await handler({ user: { id: "customer" }, body: requestBody }, res, error => { throw error; });
      assert.equal(res.body.reused, true);
      assert.equal(res.body.payu.url, "https://test.payu.in/_payment");
      assert.equal(res.body.payu.fields.txnid, order.payu_txnid);
      assert.equal(res.body.payu.fields.amount, "50.00");
      assert.equal(res.body.payu.fields.key, "test-key");
      assert.match(res.body.payu.fields.hash, /^[a-f0-9]{128}$/);
    }
    const cod = response();
    await cashTransaction({ user: { id: "customer" }, body: { ...body, checkout_key: "other-method", payment_method: "cash" } }, cod, error => { throw error; });
    assert.equal(cod.code, 409);
    assert.equal(cod.body.code, "PAYMENT_PENDING");
    assert.equal(cod.body.orderId, "existing");
    assert.equal(creates, 0);
    assert.equal(collections, 0);
  } finally {
    prisma.$transaction = transaction;
    axios.post = post;
  }
});

test("legacy pending payment blocks COD without redirecting", async () => {
  const transaction = prisma.$transaction;
  prisma.$transaction = async callback => callback({
    ...snapshot(),
    $queryRaw: async () => [{ customer_id: "customer" }],
    order: {
      findUnique: async () => null,
      findFirst: async () => ({ ...order, payu_txnid: null, payu_redirect_url: null }),
      create: async () => { throw Error("unexpected duplicate order"); },
    },
  });
  try {
    const res = response();
    await cashTransaction({ user: { id: "customer" }, body: { ...body, payment_method: "cash" } }, res, error => { throw error; });
    assert.equal(res.code, 409);
    assert.equal(res.body.code, "PAYMENT_PENDING");
    assert.match(res.body.errors[0].message, /no saved payment reference/);
    assert.equal(res.body.redirectUrl, undefined);
  } finally {
    prisma.$transaction = transaction;
  }
});

test("an unrelated cart is locked before loading products, address or version", async () => {
  const original = prisma.$transaction;
  const post = axios.post;
  axios.post = async () => { throw Error("offline"); };
  prisma.$transaction = async callback => callback({
    $queryRaw: async () => [{ customer_id: "customer" }],
    order: {
      findUnique: async () => null,
      findFirst: async ({ where }) => {
        assert.deepEqual(where, { customer_id: "customer", payment_method: "card", status: "pending" });
        return order;
      },
    },
  });
  try {
    for (const method of ["cash", "card"]) {
      const res = response();
      const params = { ...body, payment_method: method, checkout_key: "new", cart_id: "unrelated", cart_version: 33 };
      await (method === "cash" ? cashTransaction : initiatePayment)(
        { user: { id: "customer" }, body: params }, res, error => { throw error; }
      );
      assert.equal(res.code, 409);
      assert.equal(res.body.code, "PAYMENT_PENDING");
      assert.equal(res.body.orderId, order.order_id);
    }
  } finally {
    prisma.$transaction = original;
    axios.post = post;
  }
});

test("a verified failure releases COD under a fresh lock, while a capture returns the paid order", async () => {
  const original = prisma.$transaction;
  const post = axios.post;
  const find = prisma.order.findUnique;
  const findOrThrow = prisma.order.findUniqueOrThrow;
  const db = snapshot();
  let state, outcome;
  let deductions = 0, creates = 0, locks = 0;
  db.customer.findUnique = async () => ({ cart_version: state === "cancelled" ? 3 : 2 });
  prisma.order.findUnique = async () => null;
  prisma.order.findUniqueOrThrow = async () => ({ ...order, status: state });
  axios.post = async url => {
    assert.match(url, /postservice/);
    return { data: { transaction_details: {
      [order.payu_txnid]: { txnid: order.payu_txnid, amt: "50.00", ...outcome },
    } } };
  };
  prisma.$transaction = async callback => callback({
    ...db,
    $queryRaw: async () => { locks++; return [{ customer_id: "customer" }]; },
    order: {
      findUnique: async () => null,
      findFirst: async () => state === "pending" ? order : null,
      findUniqueOrThrow: async () => order,
      updateMany: async ({ where, data }) => {
        assert.equal(where.payu_txnid, order.payu_txnid);
        if (state !== where.status) return { count: 0 };
        state = data.status;
        return { count: 1 };
      },
      create: async ({ data }) => {
        assert.equal(state, "cancelled");
        creates++;
        return { ...data, order_id: "new", order_items: data.order_items.create };
      },
    },
    orderItem: { findMany: async () => order.order_items },
    cartItem: { delete: async () => { deductions++; } },
  });
  try {
    const submit = async () => {
      const res = response();
      await cashTransaction({ user: { id: "customer" }, body: { ...body, payment_method: "cash", checkout_key: "new-cod" } }, res, error => { throw error; });
      return res.body;
    };
    state = "pending";
    outcome = { status: "failure", unmappedstatus: "failed" };
    assert.deepEqual(await submit(), { sendTo: "order/new", status: "processing" });
    assert.deepEqual([creates, deductions, locks], [1, 1, 3]);

    state = "pending";
    outcome = { status: "success", unmappedstatus: "captured" };
    assert.equal((await submit()).code, "PAYMENT_RESOLVED");
    assert.equal((await reconcilePayment(order)).status, "processing");
    assert.deepEqual([creates, deductions], [1, 2]);
  } finally {
    prisma.$transaction = original;
    prisma.order.findUnique = find;
    prisma.order.findUniqueOrThrow = findOrThrow;
    axios.post = post;
  }
});

test("COD retry returns the original committed order without deducting again", async () => {
  const transaction = prisma.$transaction;
  const completed = { ...order, payment_method: "cash", status: "processing", payu_txnid: null };
  prisma.$transaction = async callback => callback({
    $queryRaw: async () => [{ customer_id: "customer" }],
    order: {
      findUnique: async () => completed,
      create: async () => { throw Error("unexpected duplicate order"); },
    },
  });
  try {
    const res = response();
    await cashTransaction({ user: { id: "customer" }, body: { ...body, payment_method: "cash" } }, res, error => { throw error; });
    assert.deepEqual(res.body, { sendTo: "order/existing", status: "processing" });
  } finally {
    prisma.$transaction = transaction;
  }
});

test("an unresolved PayU attempt never creates a second order via old COD actions", async () => {
  const transaction = prisma.$transaction;
  const post = axios.post;
  axios.post = async () => ({ data: { status: 0, msg: "Not Found" } });
  prisma.$transaction = async callback => callback({
    ...snapshot(),
    $queryRaw: async () => [{ customer_id: "customer" }],
    order: {
      findUnique: async () => null,
      findFirst: async () => order,
      create: async () => { throw Error("unexpected duplicate order"); },
    },
  });
  try {
    for (const cod_action of [undefined, "switch", "separate"]) {
      const res = response();
      await cashTransaction({ user: { id: "customer" }, body: {
        ...body, payment_method: "cash", checkout_key: "cod-key", cod_action, pending_order_id: order.order_id,
      } }, res, error => { throw error; });
      assert.equal(res.body.code, "PAYMENT_PENDING");
      assert.equal(res.body.orderId, order.order_id);
      assert.equal(res.body.payu, undefined);
    }
  } finally {
    prisma.$transaction = transaction;
    axios.post = post;
  }
});

test("verified abandoned payment is cancelled; uncertain outcomes remain pending", async () => {
  const post = axios.post;
  const transaction = prisma.$transaction;
  const find = prisma.order.findUniqueOrThrow;
  let updates = 0;
  const detail = { txnid: order.payu_txnid, amt: "50.00", status: "failure" };
  prisma.$transaction = async callback => callback({
    $queryRaw: async () => [{ customer_id: "customer" }],
    customer: { update: async () => ({}) },
    order: { updateMany: async ({ where, data }) => {
      assert.equal(where.status, "pending");
      assert.equal(data.status, "cancelled");
      updates++;
      return { count: 1 };
    } },
  });
  prisma.order.findUniqueOrThrow = async () => ({ ...order, status: "cancelled" });
  try {
    for (const state of ["dropped", "pending", "bounced", "usercancelled"]) {
      axios.post = async () => ({ data: { transaction_details: {
        [order.payu_txnid]: { ...detail, unmappedstatus: state },
      } } });
      const result = await reconcilePayment(order);
      assert.equal(result.status, ["bounced", "usercancelled"].includes(state) ? "cancelled" : "pending");
    }
    axios.post = async () => ({ data: { transaction_details: {
      [order.payu_txnid]: { status: "Not Found" },
    } } });
    assert.equal((await reconcilePayment(order)).status, "pending");
    assert.equal(updates, 2);
  } finally {
    axios.post = post;
    prisma.$transaction = transaction;
    prisma.order.findUniqueOrThrow = find;
  }
});
