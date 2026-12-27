const { test } = require("node:test");
const assert = require("node:assert/strict");
const nodemailer = require("nodemailer");
const { sendOrderConfirmationEmail } = require("../services/emailService");

test("order email delivery is opt-in outside production and always enabled in production", async () => {
  const originalTransport = nodemailer.createTransport;
  const originalEnv = process.env.NODE_ENV;
  const originalToggle = process.env.ENABLE_DEV_ORDER_EMAILS;
  let deliveries = 0;
  nodemailer.createTransport = () => ({
    sendMail: async () => {
      deliveries++;
      return { messageId: "test" };
    },
  });

  try {
    for (const [environment, toggle, expected] of [
      [undefined, undefined, false],
      ["development", undefined, false],
      ["development", "false", false],
      ["development", "true", true],
      ["production", undefined, true],
      ["production", "false", true],
      ["production", "true", true],
    ]) {
      if (environment === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = environment;
      if (toggle === undefined) delete process.env.ENABLE_DEV_ORDER_EMAILS;
      else process.env.ENABLE_DEV_ORDER_EMAILS = toggle;
      for (const paymentMethod of ["cash", "card"]) {
        const before = deliveries;
        const result = await sendOrderConfirmationEmail({
          toEmail: "test@example.invalid",
          order: { order_id: "order", order_amount: 100 },
          paymentMethod,
        });
        assert.equal(deliveries - before, Number(expected));
        assert.equal(result.success, true);
        assert.equal(Boolean(result.skipped), !expected);
      }
    }
  } finally {
    nodemailer.createTransport = originalTransport;
    if (originalEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = originalEnv;
    if (originalToggle === undefined) delete process.env.ENABLE_DEV_ORDER_EMAILS;
    else process.env.ENABLE_DEV_ORDER_EMAILS = originalToggle;
  }
});
