const CustomError = require("./CustomError");

class CartChangedError extends CustomError {
  errorCode = 409;
  errorType = "CART_CHANGED";

  constructor() {
    super("Your cart has changed. Review your cart and try again.");
    Object.setPrototypeOf(this, CartChangedError.prototype);
  }

  serializeErrors() {
    return [{ message: this.message }];
  }
}

module.exports = CartChangedError;
