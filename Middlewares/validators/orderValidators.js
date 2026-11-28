import { body } from "express-validator";

export const validateCreateOrder = [
  body("items").isArray({ min: 1 }).withMessage("Cart must have at least one item"),
  body("items.*.lineTotal").isFloat({ min: 0 }).withMessage("Each item needs a valid lineTotal"),
  body("items.*.quantity").isFloat({ gt: 0 }).withMessage("Each item needs a positive quantity"),
  body("branch").notEmpty().withMessage("branch is required").isMongoId().withMessage("branch must be a valid id"),
  body("clientSaleId").optional().isString().trim(),
];

export const validateSyncBatch = [
  body("sales").isArray({ min: 1 }).withMessage("sales must be a non-empty array"),
  body("sales.*.clientSaleId").isString().trim().notEmpty().withMessage("Each queued sale needs a clientSaleId"),
  body("sales.*.items").isArray({ min: 1 }).withMessage("Each queued sale needs at least one item"),
  body("sales.*.branch").isMongoId().withMessage("Each queued sale needs a valid branch id"),
  body("sales.*.soldAt").optional().isISO8601().withMessage("soldAt must be a valid date"),

  // ---- Payment legs (all optional: old queued sales only carry amountPaid) ----
  body("sales.*.cashPayment.cashAmount")
    .optional({ nullable: true }).isFloat({ min: 0 }).withMessage("cashAmount must be 0 or more"),
  body("sales.*.cashPayment.tillAmount")
    .optional({ nullable: true }).isFloat({ min: 0 }).withMessage("tillAmount must be 0 or more"),
  body("sales.*.cashPayment.cashReceived")
    .optional({ nullable: true }).isFloat({ min: 0 }).withMessage("cashReceived must be 0 or more"),
  body("sales.*.cashPayment.rewardAmount")
    .optional({ nullable: true }).isFloat({ min: 0 }).withMessage("rewardAmount must be 0 or more"),
  body("sales.*.cashPayment.rewardIdentifier")
    .optional({ nullable: true }).isString().trim(),

  // ---- Customer who earns points on this sale ----
  body("sales.*.rewardIdentifier")
    .optional({ nullable: true }).isString().trim(),

  // ---- Credit sale ----
  body("sales.*.credit.customerName")
    .optional({ nullable: true }).isString().trim().notEmpty().withMessage("Credit needs a customer name"),
  body("sales.*.credit.customerPhone")
    .optional({ nullable: true }).isString().trim(),
  body("sales.*.credit.dueDate")
    .optional({ nullable: true }).isString().trim(),
];
