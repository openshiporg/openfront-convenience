import { graphql, list } from "@keystone-6/core";
import { relationship, select, text, timestamp, virtual } from "@keystone-6/core/fields";

import { tenantAccess } from "../access";
import { businessField, centsField, metadataField, quantityField } from "./modelFields";
import { trackingFields } from "./trackingFields";
import { requiredRelationshipHooks, validateEffectiveInterval } from "./validation";

export const PriceBookEntry = list({
  access: tenantAccess("canReadPricing", "canManagePricing", { create: false, update: false, delete: false }),
  hooks: {
    validateInput(args) {
      requiredRelationshipHooks("business", "priceBook", "variant").validateInput(args);
      const resolvedData = args.resolvedData ?? {};
      validateEffectiveInterval({
        startsAt: resolvedData.startsAt ?? args.item?.startsAt,
        endsAt: resolvedData.endsAt ?? args.item?.endsAt,
        addValidationError: args.addValidationError,
      });
    },
  },
  ui: {
    labelField: "label",
    listView: { initialColumns: ["label", "amountCents", "status", "startsAt"] },
  },
  fields: {
    business: businessField(),
    priceBook: relationship({ ref: "PriceBook.entries" }),
    variant: relationship({ ref: "ProductVariant.priceEntries" }),
    // What staff see as the entry's title: the item and its price book, not the internal lookup key.
    label: virtual({
      field: graphql.field({
        type: graphql.String,
        async resolve(item, _args, context) {
          const entry = item as { variantId?: string | null; priceBookId?: string | null; lookupKey?: string };
          const [variant, book] = await Promise.all([
            entry.variantId ? context.db.ProductVariant.findOne({ where: { id: entry.variantId } }) : null,
            entry.priceBookId ? context.db.PriceBook.findOne({ where: { id: entry.priceBookId } }) : null,
          ]);
          const v = variant as { title?: string; sku?: string; productId?: string | null } | null;
          const product = v?.productId ? ((await context.db.Product.findOne({ where: { id: v.productId } })) as { title?: string } | null) : null;
          const itemName = [product?.title, v?.title || v?.sku].filter(Boolean).join(", ") || "Price";
          const bookName = (book as { name?: string } | null)?.name;
          return bookName ? itemName + " · " + bookName : itemName;
        },
      }),
      ui: { createView: { fieldMode: "hidden" }, itemView: { fieldMode: "read" }, listView: { fieldMode: "read" } },
    }),
    lookupKey: text({ isIndexed: "unique", validation: { isRequired: true }, ui: { description: "Internal key used by the register to find this price." } }),
    amountCents: centsField(),
    minQuantity: quantityField({ defaultValue: "1.0000", min: "0.0001" }),
    maxQuantity: quantityField({ required: false, min: "0.0001" }),
    status: select({
      type: "enum",
      options: [
        { label: "Draft", value: "draft" },
        { label: "Active", value: "active" },
        { label: "Inactive", value: "inactive" },
      ],
      defaultValue: "draft",
      validation: { isRequired: true },
    }),
    startsAt: timestamp(),
    endsAt: timestamp(),
    metadata: metadataField(),
    ...trackingFields,
  },
});
