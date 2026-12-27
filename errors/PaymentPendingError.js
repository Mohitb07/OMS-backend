const CustomError = require("./CustomError");

module.exports = class PaymentPendingError extends CustomError {
  errorCode = 409;
  errorType = "PAYMENT_PENDING";

  constructor() {
    super("Your cart is locked while your online payment is pending. Check the order in your cart.");
    Object.setPrototypeOf(this, PaymentPendingError.prototype);
  }

  serializeErrors() {
    return [{ message: this.message }];
  }
};
