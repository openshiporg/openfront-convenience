-- Additive: order ahead. An online basket may carry the pickup time the shopper chose, and the
-- sale remembers it. NULL keeps today's "as soon as possible" behaviour.
ALTER TABLE "Cart" ADD COLUMN "scheduledFor" TIMESTAMP(3);
ALTER TABLE "Sale" ADD COLUMN "scheduledFor" TIMESTAMP(3);
