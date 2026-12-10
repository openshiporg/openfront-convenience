NEVER build outbox/texting/email notification machinery or cron/worker services. External events = Openfront Commerce webhooks (features/webhooks) only.

Time-based state is computed on read, advanced idempotently on the request that touches it, or advanced by a staff button (operational alerts: Exceptions > "Evaluate now"). No setInterval/setTimeout loops, cron services or workers.

# Working in this repo

## Where things live
- Records: `features/keystone/models/` (one file per list, registered in `models/index.ts`). `docs/schema-map.md` describes every list. `schema.prisma` and `schema.graphql` are generated; never edit them by hand.
- Workflows (anything that changes money, stock or state): `features/keystone/mutations/*Operations.ts`, registered with their GraphQL types in `mutations/index.ts`. Shared rules are in `features/keystone/lib/` (pricing and tax `retailPricing.ts`, quantities `quantity.ts`, state changes `transitionPolicy.ts`, store-day maths `reconciliation.ts`).
- Permissions: the list is in `features/keystone/access.ts`; a role holds a set of them per business and store. Each workflow names the one it needs.
- Staff pages: `app/dashboard/(admin)/platform/<page>/page.tsx` is one line pointing at `features/platform/<page>/`. Each page reads one projection (`mutations/platformProjection.ts`, one branch per page) and posts forms to server actions in `features/platform/actions.ts`.
- Register: `features/platform/pos/` (`FastCheckoutStation.tsx` is the scan-and-pay screen, `fast-pos-actions.ts` its server calls, `PosPage.tsx` the tabs around it).
- Shop: `app/(shop)/` and `features/storefront/`; its server calls are `mutations/storefrontOperations.ts` and `pickupOperations.ts`.
- Payments: one adapter per provider in `features/integrations/payment/` (`types.ts` is the contract, `index.ts` the registry). Stripe takes online payment; `manual_external` is the counter card machine.

## Adding a workflow, the way the existing ones are built
1. Write the operation in the matching `*Operations.ts` and wrap it in `runIdempotentOperation` (`mutations/operationRunner.ts`). That gives it the permission check, the store scope, one-time execution per idempotency key and the audit record. Do the work inside the transaction it hands you.
2. Register the mutation and its input type in `mutations/index.ts`. If it is a register command, add its scope to `lib/retailResultBoundary.ts` and `lib/retailCashBoundary.ts`.
3. Add a server action in `features/platform/actions.ts` (`executeOperation`) and its notice text in `OPERATION_NOTICES`. Money fields named `…Cents` are typed in dollars and date-times in store time; `features/platform/lib/form-values.ts` converts them.
4. Put the form on the page with the kit in `features/platform/components/PlatformPage.tsx` (`FormGrid`, `HiddenScope`, `TextField`, `SelectField`). Pickers come from the page's projection `controls`; label records with `shortRef` (`features/platform/lib/labels.ts`), never a raw record number.
5. A new page also needs its path in `operationPaths` (`actions.ts`), a permission entry in the projection, and a sidebar entry (`features/dashboard/lib/sidebarAccess.ts`).

## Rules that keep it sound
- Money is integer cents with a currency code on the record; quantities are 4-decimal strings; tax and prices are resolved by `retailPricing.ts` for both the register and the shop. Do not compute them anywhere else.
- Every record carries `business` and `store`. Nothing may assume one store, one register or one employee.
- State changes go through the transition tables (`transitionPolicy.ts`), not ad-hoc status writes.

## Run, check, migrate
- `npm run dev` (needs `DATABASE_URL` and a 32+ character `SESSION_SECRET`).
- Before a commit: `npm run typecheck`, `npm run lint`, `npm run test`.
- After changing a model: `npm run migrate:gen` against a scratch database, commit the new folder under `migrations/`; `npm run migrate` applies it on release.
