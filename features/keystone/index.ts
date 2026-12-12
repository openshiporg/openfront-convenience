import { createAuth } from "@keystone-6/auth";
import { config } from "@keystone-6/core";
import { statelessSessions } from "@keystone-6/core/session";
import bcrypt from "bcryptjs";
import "dotenv/config";

import {
  hasPermission,
  isHumanPlatformAdmin,
  permissionKeys,
  scopesStillHeldByCreator,
  type Session,
} from "./access";
import { parseMachineApiToken } from "./lib/machineAuth";
import { sendPasswordResetEmail } from "./lib/mail";
import { models } from "./models";
import { extendGraphqlSchema } from "./mutations";
import { s3ForcePathStyle } from "./lib/s3-storage";
import { pooledDatabaseUrl } from './database-url';
import { withMcpBearerSessions } from './mcp-oauth/session';
import { throwKeystonePrismaErrors } from './lib/keystonePrismaErrors';

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required`);
  return value;
}

// Product photos use the same S3 settings as E-commerce (the five S3_* values).
function productionEnv(name: string, developmentFallback: string): string {
  if (process.env[name]) return process.env[name]!;
  if (process.env.NODE_ENV === "production") {
    throw new Error(`${name} is required in production`);
  }
  return developmentFallback;
}

const databaseURL = requiredEnv("DATABASE_URL");
const sessionSecret = requiredEnv("SESSION_SECRET");
if (sessionSecret.length < 32) {
  throw new Error("SESSION_SECRET must be at least 32 characters long");
}

export const basePath = "/dashboard";

const bucketName = productionEnv("S3_BUCKET_NAME", "keystone-test");
const region = productionEnv("S3_REGION", "ap-southeast-2");
const accessKeyId = productionEnv("S3_ACCESS_KEY_ID", "keystone");
const secretAccessKey = productionEnv("S3_SECRET_ACCESS_KEY", "keystone");
const endpoint = productionEnv("S3_ENDPOINT", "https://sfo3.digitaloceanspaces.com");

const sessionConfig = {
  maxAge: 60 * 60 * 24 * 30,
  secret: sessionSecret,
};

const browserSessions = statelessSessions(sessionConfig);
const sessionStrategy = {
  ...browserSessions,
  async start(args: Parameters<typeof browserSessions.start>[0]) {
    const data = args.data as {
      itemId?: string;
      listKey?: string;
      sessionVersion?: number;
    };
    if (data.itemId && data.listKey === "User") {
      const user = await args.context.prisma.user.findUnique({
        where: { id: data.itemId },
        select: { sessionVersion: true },
      });
      if (!user) return undefined;
      return browserSessions.start({
        ...args,
        data: { ...data, sessionVersion: user.sessionVersion },
      });
    }
    return browserSessions.start(args);
  },
  async get(args: Parameters<typeof browserSessions.get>[0]) {
    const authorization = args.context.req?.headers.authorization;
    const header = Array.isArray(authorization)
      ? authorization[0]
      : authorization;
    if (!header?.startsWith("Bearer ")) {
      const session = (await browserSessions.get(args)) as
        | {
            itemId?: string;
            listKey?: string;
            sessionVersion?: number | null;
          }
        | undefined;
      if (!session?.itemId || session.listKey !== "User") return undefined;
      const user = await args.context.prisma.user.findUnique({
        where: { id: session.itemId },
        select: { sessionVersion: true },
      });
      if (
        !user ||
        !Number.isSafeInteger(session.sessionVersion) ||
        session.sessionVersion !== user.sessionVersion
      )
        return undefined;
      // createAuth's outer session wrapper hydrates current User, Employee,
      // Role, and Store data after this version check on every request.
      return session;
    }

    const token = header.slice("Bearer ".length).trim();
    const parsed = parseMachineApiToken(token);
    if (!parsed) return undefined;
    const key = await args.context.prisma.apiKey.findUnique({
      where: { keyPrefix: parsed.keyPrefix },
      select: {
        id: true,
        businessId: true,
        business: { select: { status: true } },
        createdById: true,
        secretHash: true,
        scopes: true,
        allStores: true,
        stores: { select: { id: true } },
        status: true,
        expiresAt: true,
        lastUsedAt: true,
        failedAuthCount: true,
        failedAuthResetAt: true,
      },
    });
    const now = new Date();
    const valid = Boolean(
      key?.createdById &&
      key.business?.status === "active" &&
      key.status === "active" &&
      (!key.expiresAt || key.expiresAt > now) &&
      (await bcrypt.compare(token, key.secretHash)),
    );
    if (key) {
      const activeFailureWindow = Boolean(
        key.failedAuthResetAt && key.failedAuthResetAt > now,
      );
      if (
        valid &&
        (key.failedAuthCount > 0 ||
          key.failedAuthResetAt ||
          !key.lastUsedAt ||
          key.lastUsedAt.getTime() < now.getTime() - 60_000)
      ) {
        await args.context.prisma.apiKey.update({
          where: { id: key.id },
          data: {
            lastUsedAt: now,
            failedAuthCount: 0,
            failedAuthResetAt: null,
          },
        });
      } else if (!activeFailureWindow) {
        // At most one evidence write per public prefix/window. Invalid suffixes
        // never disable the credential and cannot amplify database writes.
        await args.context.prisma.apiKey.update({
          where: { id: key.id },
          data: {
            failedAuthCount: Math.min(1_000_000, key.failedAuthCount + 1),
            failedAuthResetAt: new Date(now.getTime() + 5 * 60 * 1000),
          },
        });
      }
    }
    if (!valid || !key?.createdById) return undefined;
    const validPermissions = new Set<string>(permissionKeys);
    const scopes = Array.isArray(key.scopes)
      ? key.scopes.filter(
          (scope: unknown): scope is string =>
            typeof scope === "string" && validPermissions.has(scope),
        )
      : [];
    // Re-check the creator's current authority on every use, not only at issue.
    const creator = await args.context.prisma.user.findUnique({
      where: { id: key.createdById },
      select: {
        id: true,
        isPlatformAdmin: true,
        platformAdminApprovedAt: true,
        employees: {
          where: { businessId: key.businessId, status: "active" },
          select: {
            id: true,
            status: true,
            business: { select: { id: true, status: true } },
            stores: { select: { id: true, businessId: true } },
            role: true,
          },
        },
      },
    });
    const heldScopes = scopesStillHeldByCreator(scopes, key.businessId, creator as never);
    return {
      itemId: key.createdById,
      listKey: "User",
      apiKeyId: key.id,
      apiKeyBusinessId: key.businessId,
      apiKeyScopes: heldScopes,
      apiKeyStoreIds: key.stores.map((store: { id: string }) => store.id),
      // An all-store key needs a still-approved platform-admin creator, as at issue.
      apiKeyAllStores: key.allStores && Boolean(creator?.isPlatformAdmin && creator.platformAdminApprovedAt),
    };
  },
};

const rolePermissionSelection = permissionKeys.join("\n");

function addConvenienceDatabaseConstraints(schema: string): string {
  const appendDirectives = (modelName: string, directives: string[]) => {
    const pattern = new RegExp(`model ${modelName} \\{[\\s\\S]*?\\n\\}`);
    const model = schema.match(pattern)?.[0];
    if (!model)
      throw new Error(`Generated Prisma schema is missing ${modelName}`);
    const missing = directives.filter(
      (directive) => !model.includes(directive),
    );
    if (!missing.length) return;
    schema = schema.replace(
      model,
      model.replace(
        /\n\}$/,
        `\n${missing.map((directive) => `  ${directive}`).join("\n")}\n}`,
      ),
    );
  };
  appendDirectives("Employee", [
    '@@unique([businessId, userId], map: "Employee_business_user_key")',
  ]);
  appendDirectives("FuelTransaction", [
    '@@unique([siteId, controllerTransactionId], map: "FuelTransaction_site_controller_key")',
    '@@unique([tenderId], map: "FuelTransaction_tender_key")',
  ]);
  return schema;
}

// Lists edited directly (not through domain commands): media only.
const genericMediaConfiguration = new Set(["ProductImage"]);
const genericIdentityAndTenantConfiguration = new Set([
  "Business",
  "Store",
  "User",
  "Employee",
  "Role",
]);
function hiddenWithoutQueryAccess(listKey: string, model: (typeof models)[keyof typeof models]) {
  const query = (model.access as { operation?: { query?: unknown } } | undefined)?.operation?.query;
  if (typeof query !== "function") return undefined;
  return ({ session }: { session?: unknown }) => {
    try {
      return !(query as (args: unknown) => unknown)({ session, listKey, operation: "query" });
    } catch {
      return false;
    }
  };
}
function hiddenCreateWithoutAccess(listKey: string, model: (typeof models)[keyof typeof models]) {
  const create = (model.access as { operation?: { create?: unknown } } | undefined)?.operation?.create;
  if (typeof create !== "function") return undefined;
  return ({ session }: { session?: unknown }) => {
    try {
      return !(create as (args: unknown) => unknown)({ session, listKey, operation: "create" });
    } catch {
      return false;
    }
  };
}
// A where-filter or orderBy through a relationship reads the related list, and a filter on a
// read-gated scalar reveals it, so both need the permission that reads the target. Secrets,
// digests and session counters are never filterable for anyone. Applied to every field of
// every list; an explicit isFilterable/isOrderable: false on a field is kept.
const neverFilterable = /(password|posPin|secret|token|digest|hash|credentialReference|sessionVersion)/i;
const peopleLists = new Set(["User", "Employee"]);
function canQueryList(targetKey: string, args: Record<string, unknown>): boolean {
  const session = args.session as Session | undefined;
  if (!session) return false;
  if (peopleLists.has(targetKey)) {
    return hasPermission({ session }, "canReadPeople") || hasPermission({ session }, "canManagePeople");
  }
  const query = (models as Record<string, any>)[targetKey]?.access?.operation?.query;
  if (typeof query !== "function") return false;
  try {
    return Boolean(query({ ...args, listKey: targetKey, operation: "query" }));
  } catch {
    return false;
  }
}
function gateFilterAndOrder(listKey: string, fields: Record<string, any>) {
  return Object.fromEntries(
    Object.entries(fields).map(([name, build]) => {
      if (typeof build !== "function") return [name, build];
      return [
        name,
        (args: unknown) => {
          const field = build(args);
          const kind = field?.dbField?.kind;
          if (!kind || kind === "none") return field;
          // Keep static refusals static so the field stays out of the where/orderBy schema.
          if (neverFilterable.test(name)) return { ...field, isFilterable: false, isOrderable: false };
          const staticOff = (value: unknown) => value === false;
          const target = kind === "relation" ? (field.dbField.list as string) : null;
          const readRule = typeof field.access === "function" ? field.access : field.access?.read;
          const gate = async (own: unknown, ctx: Record<string, unknown>) => {
            if (own === false || neverFilterable.test(name)) return false;
            if (typeof own === "function" && !(await own(ctx))) return false;
            if (target && !canQueryList(target, ctx)) return false;
            if (typeof readRule === "function") {
              try {
                if (!(await readRule({ ...ctx, operation: "read", item: undefined }))) return false;
              } catch {
                return false;
              }
            }
            return true;
          };
          return {
            ...field,
            isFilterable: staticOff(field.isFilterable) ? false : (ctx: Record<string, unknown>) => gate(field.isFilterable, ctx),
            isOrderable: staticOff(field.isOrderable) ? false : (ctx: Record<string, unknown>) => gate(field.isOrderable, ctx),
          };
        },
      ];
    }),
  );
}

const boundedModels = Object.fromEntries(
  Object.entries(models).map(([key, model]) => {
    if (genericMediaConfiguration.has(key)) return [key, model];
    const workflowOnly = !genericIdentityAndTenantConfiguration.has(key);
    const existingOmit =
      typeof model.graphql?.omit === "object" ? model.graphql.omit : {};
    return [
      key,
      {
        ...model,
        fields: gateFilterAndOrder(key, model.fields as Record<string, any>),
        // Match the generic UI to the same workflow-only mutation boundary.
        // Per-field hidden/read modes remain intact; domain commands own edits.
        ui: {
          ...model.ui,
          // Hide a list from the sidebar when the signed-in person fails the list's own query access.
          isHidden: model.ui?.isHidden ?? hiddenWithoutQueryAccess(key, model),
          // No "Create" link or form for a person whose role cannot create in this list.
          hideCreate: model.ui?.hideCreate ?? hiddenCreateWithoutAccess(key, model),
          ...(workflowOnly ? { itemView: { ...model.ui?.itemView, defaultFieldMode: "read" as const } } : {}),
        },
        graphql: {
          ...model.graphql,
          omit: {
            ...existingOmit,
            // Role managers may retire unassigned roles (E-commerce parity);
            // Role access + validateDelete gate it. Every other list stays delete-free.
            delete: key !== "Role",
            ...(workflowOnly ? { create: true, update: true } : {}),
          },
        },
      },
    ];
  }),
) as typeof models;

const { withAuth } = createAuth({
  listKey: "User",
  identityField: "email",
  secretField: "password",
  initFirstItem: {
    fields: ["name", "email", "password"],
    itemData: {
      // The first user administers the platform and runs onboarding, as the
      // first user does in E-commerce.
      isPlatformAdmin: true,
      platformAdminApprovedAt: new Date(),
      onboardingStatus: "not_started",
    },
  },
  passwordResetLink: {
    async sendToken(args) {
      // Someone with a staff record resets on the dashboard; a shopper resets on the shop.
      const staff = await args.context.sudo().db.Employee.count({ where: { user: { id: { equals: String(args.itemId) } } } });
      await sendPasswordResetEmail(args.token, args.identity, undefined, staff ? "staff" : "customer");
    },
  },
  sessionData: `
    name
    email
    isPlatformAdmin
    platformAdminApprovedAt
    sessionVersion
    employees {
      id
      status
      business { id status }
      stores { id business { id status } }
      role {
        id
        name
        business { id }
        ${rolePermissionSelection}
      }
    }
  `,
});

export default withAuth(
  config({
    db: {
      provider: "postgresql",
      url: pooledDatabaseUrl(databaseURL),
      // Keystone returns failed queries as values; this makes them throw so transactions roll back.
      extendPrismaClient: throwKeystonePrismaErrors,
      extendPrismaSchema: addConvenienceDatabaseConstraints,
    },
    lists: boundedModels,
    storage: {
      my_images: {
        kind: "s3",
        type: "image",
        bucketName,
        region,
        accessKeyId,
        secretAccessKey,
        endpoint,
        signed: { expiry: 5000 },
        forcePathStyle: s3ForcePathStyle(endpoint),
      },
    },
    ui: {
      isAccessAllowed: ({ session }) =>
        Boolean(
          !(session as { apiKeyId?: string } | undefined)?.apiKeyId &&
          (isHumanPlatformAdmin(session as Session | undefined) ||
            hasPermission(
              { session: session as Session | undefined },
              "canAccessDashboard",
            )),
        ),
      basePath,
    },
    // MCP OAuth bearer tokens resolve to the approving user; everything else is unchanged.
    session: withMcpBearerSessions(sessionStrategy),
    graphql: {
      extendGraphqlSchema,
    },
  }),
);
