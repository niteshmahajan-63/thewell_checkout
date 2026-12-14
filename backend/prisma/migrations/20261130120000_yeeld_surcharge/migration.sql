-- AlterTable
ALTER TABLE "public"."checkout_clients" ADD COLUMN     "stripe_subscription_id" TEXT,
ADD COLUMN     "surcharge_amount" DECIMAL(10,2),
ADD COLUMN     "surcharge_percentage" DECIMAL(5,2),
ADD COLUMN     "yeeld_transaction_id" TEXT,
ADD COLUMN     "zip_code" TEXT;

