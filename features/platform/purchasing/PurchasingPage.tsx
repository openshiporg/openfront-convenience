import {
  configureVendorAction,
  configureVendorItemAction,
  createPurchaseOrderAction,
  receivePurchaseOrderAction,
  transitionPurchaseOrderAction,
} from "../actions";
import {
  ActionPanel,
  EnumField,
  FormGrid,
  HiddenScope,
  LookupForm,
  PlatformPage,
  SelectField,
  TextField,
} from "../components/PlatformPage";
import Link from "next/link";

import { DataTable, PanelGrid, StatusText, Td, Th, Tr, formatMeasure, type DotTone } from "../components/cv-ui";
import { shortRef } from "../lib/labels";
import { formatWhen, scopeQuery } from "../lib/scope";
import {
  FormDisclosure,
  Prerequisite,
  QueueSection,
  StateText,
  TableSection,
  cellLinkClass,
  monoCellClass,
} from "../stock/components/table-kit";
import { Workbench } from "../components/Workbench";
import { getPlatformProjection, type PlatformSearch } from "../lib/projection";

const path = "/dashboard/platform/purchasing";

export async function PurchasingPage({
  searchParams,
}: {
  searchParams: PlatformSearch;
}) {
  const state = await getPlatformProjection("purchasing", searchParams);
  const projection = state.projection;
  const controls = projection?.controls ?? {};
  const q = projection ? scopeQuery(projection) : "";
  // Projection rows are this store's purchase orders: title is the PO number, detail the vendor.
  const orders = projection?.rows ?? [];
  const NEXT: Record<string, { rank: number; tone: DotTone; label: string }> = {
    approved: { rank: 0, tone: "warn", label: "Receive" },
    partially_received: { rank: 0, tone: "warn", label: "Receive rest" },
    submitted: { rank: 1, tone: "info", label: "Approve" },
    draft: { rank: 2, tone: "muted", label: "Submit" },
  };
  const waiting = orders
    .filter((order) => order.status in NEXT)
    .sort(
      (a, b) =>
        NEXT[a.status].rank - NEXT[b.status].rank ||
        new Date(a.occurredAt ?? 0).getTime() - new Date(b.occurredAt ?? 0).getTime(),
    );
  const orderCells = (order: (typeof orders)[number]) => (
    <>
      <Td>
        <Link className={`${cellLinkClass} font-mono text-xs`} href={`/dashboard/platform/purchase-orders/${order.id}${q}`}>
          {shortRef(order.title)}
        </Link>
      </Td>
      <Td className="[overflow-wrap:anywhere]">{order.detail || "—"}</Td>
      <Td priority={2} className="whitespace-nowrap text-xs text-muted-foreground">
        {order.occurredAt ? formatWhen(order.occurredAt, projection?.timezone) : "—"}
      </Td>
      <Td align="right">{formatMeasure(order.metric)}</Td>
    </>
  );
  const orderHead = (last: string) => (
    <>
      <Th>PO</Th>
      <Th>Vendor</Th>
      <Th priority={2}>Ordered</Th>
      <Th align="right">Total</Th>
      <Th>{last}</Th>
    </>
  );
  const vendors = controls.vendors ?? [];
  // Only a search that ran and came back empty is "no match": a failed read has its own alert, and no search says nothing.
  const noMatch = (search: string | null, options: unknown[] | undefined, text: string) => (search && options?.length === 0 ? text : false);
  // A lookup reloads the page, so the panel it sits in opens again with its answer.
  const orderLookup = Boolean(state.purchaseOrderSearch || state.vendorSearch || state.vendorItemSearch);
  const vendorLookup = Boolean(state.vendorSearch || state.variantSearch || state.vendorItemSearch);
  return (
    <PlatformPage
      title="Purchasing"
      {...state}
      showMetrics={false}
    >
      {projection ? (
        <QueueSection title="Needs you" count={waiting.length} empty="No purchase orders waiting to be received, approved or submitted">
          <DataTable>
            <thead>
              <tr>{orderHead("Next")}</tr>
            </thead>
            <tbody>
              {waiting.map((order) => (
                <Tr key={order.id}>
                  {orderCells(order)}
                  <Td>
                    <StateText tone={NEXT[order.status].tone} label={NEXT[order.status].label} />
                  </Td>
                </Tr>
              ))}
            </tbody>
          </DataTable>
        </QueueSection>
      ) : null}
      {projection ? (
        <Workbench
          scope="purchasing"
          sections={[
            {
              id: "orders",
              label: "Orders",
              count: orders.length,
              content: (
                <>
                  <TableSection title="Purchase orders" count={orders.length} empty="No purchase orders yet" head={orderHead("Status")}>
                    {orders.map((order) => (
                      <Tr key={order.id}>
                        {orderCells(order)}
                        <Td>
                          <StatusText status={order.status} />
                        </Td>
                      </Tr>
                    ))}
                  </TableSection>
                  <FormDisclosure summary="Create or move a purchase order" defaultOpen={!orders.length || orderLookup}>
                  {!vendors.length && !state.vendorSearch ? (
                    <Prerequisite text="No vendors yet" href={`/dashboard/platform/vendors${q}`} link="Vendors" />
                  ) : null}
                  <div className="grid min-w-0 gap-4 lg:grid-cols-2 2xl:grid-cols-3">
                    <LookupForm
                      action={path}
                      keep={{ businessId: projection.businessId, storeId: projection.storeId, variantSearch: state.variantSearch, vendorItemSearch: state.vendorItemSearch, vendorSearch: state.vendorSearch, purchaseOrderLineSearch: state.purchaseOrderLineSearch }}
                      name="purchaseOrderSearch"
                      label="PO number"
                      placeholder="Full PO number"
                      defaultValue={state.purchaseOrderSearch}
                      submit="Find"
                      empty={state.purchaseOrderSearch && !controls.purchaseOrderTransitionOptions?.length ? "No purchase order with that number" : false}
                    />
                    <LookupForm
                      action={path}
                      keep={{ businessId: projection.businessId, storeId: projection.storeId, variantSearch: state.variantSearch, vendorItemSearch: state.vendorItemSearch, purchaseOrderLineSearch: state.purchaseOrderLineSearch, purchaseOrderSearch: state.purchaseOrderSearch }}
                      name="vendorSearch"
                      label="Vendor"
                      placeholder="Name or vendor number"
                      defaultValue={state.vendorSearch}
                      submit="Find"
                      empty={state.vendorSearch && !controls.vendors?.length ? "No matching vendor" : false}
                    />
                    <LookupForm
                      action={path}
                      keep={{ businessId: projection.businessId, storeId: projection.storeId, variantSearch: state.variantSearch, vendorSearch: state.vendorSearch, purchaseOrderLineSearch: state.purchaseOrderLineSearch, purchaseOrderSearch: state.purchaseOrderSearch }}
                      name="vendorItemSearch"
                      label="Vendor item"
                      placeholder="Supplier SKU"
                      defaultValue={state.vendorItemSearch}
                      submit="Find"
                      empty={noMatch(state.vendorItemSearch, controls.vendorItems, "No vendor item with that SKU")}
                    />
                  </div>
                  <PanelGrid>
                    <ActionPanel title="Create purchase order">
                      <FormGrid
                        action={createPurchaseOrderAction}
                        submit="Create draft PO"
                      >
                        <HiddenScope projection={projection} returnPath={path} />
                        <SelectField
                          label="Vendor"
                          name="vendorId"
                          options={controls.vendors ?? []}
                        />
                        <SelectField
                          label="Buyer"
                          name="employeeId"
                          options={controls.employees ?? []}
                        />
                        <SelectField
                          label="Product variant"
                          name="variantId"
                          options={controls.productVariants ?? []}
                        />
                        <SelectField
                          label="Vendor item (optional)"
                          name="vendorItemId"
                          options={controls.vendorItems ?? []}
                          required={false}
                        />
                        <TextField
                          label="Quantity ordered"
                          name="quantityOrdered"
                          inputMode="decimal"
                          required
                        />
                        <TextField
                          label="Unit cost cents when no vendor item"
                          name="unitCostCents"
                          type="number"
                          min="0"
                          step="1"
                        />
                        <TextField label="Expected at (ISO)" name="expectedAt" />
                        <TextField label="Notes" name="notes" />
                      </FormGrid>
                    </ActionPanel>
                    <ActionPanel title="Submit, approve, or cancel">
                      <FormGrid
                        action={transitionPurchaseOrderAction}
                        submit="Apply transition"
                      >
                        <HiddenScope projection={projection} returnPath={path} />
                        <SelectField
                          label="Purchase order"
                          name="purchaseOrderId"
                          options={controls.purchaseOrderTransitionOptions ?? []}
                        />
                        <SelectField
                          label="Purchasing employee"
                          name="employeeId"
                          options={controls.employees ?? []}
                        />
                        <EnumField
                          label="Next state"
                          name="nextStatus"
                          values={[
                            { value: "submitted", label: "Submit" },
                            { value: "approved", label: "Approve" },
                            { value: "cancelled", label: "Cancel" },
                          ]}
                        />
                      </FormGrid>
                    </ActionPanel>
                  </PanelGrid>
                  </FormDisclosure>
                </>
              ),
            },
            {
              id: "receive",
              label: "Receive",
              content: (
                <>
                  <LookupForm
                    action={path}
                    keep={{ businessId: projection.businessId, storeId: projection.storeId, variantSearch: state.variantSearch, vendorItemSearch: state.vendorItemSearch, vendorSearch: state.vendorSearch, purchaseOrderSearch: state.purchaseOrderSearch }}
                    name="purchaseOrderLineSearch"
                    label="Receiving line"
                    placeholder="Item or supplier SKU"
                    defaultValue={state.purchaseOrderLineSearch}
                    submit="Find"
                    empty={false}
                  />
                  {!(controls.purchaseOrderLines ?? []).length ? (
                    <Prerequisite
                      text={state.purchaseOrderLineSearch ? "No open line matches that search." : "No approved purchase-order lines are open to receive."}
                      href={`/dashboard/platform/purchase-orders${q}`}
                      link="Purchase orders"
                    />
                  ) : null}
                  <PanelGrid>
                    <ActionPanel title="Receive purchase-order line">
                      <FormGrid
                        action={receivePurchaseOrderAction}
                        submit="Post receiving"
                      >
                        <HiddenScope projection={projection} returnPath={path} />
                        <SelectField
                          label="Purchase order"
                          name="purchaseOrderId"
                          options={controls.purchaseOrders ?? []}
                        />
                        <SelectField
                          label="Purchase-order line"
                          name="purchaseOrderLineId"
                          options={controls.purchaseOrderLines ?? []}
                        />
                        <SelectField
                          label="Inventory location"
                          name="locationId"
                          options={controls.inventoryLocations ?? []}
                        />
                        <SelectField
                          label="Receiver"
                          name="employeeId"
                          options={controls.employees ?? []}
                        />
                        <TextField
                          label="Vendor document / invoice"
                          name="vendorDocumentNumber"
                        />
                        <TextField
                          label="Accepted quantity"
                          name="quantityAccepted"
                          inputMode="decimal"
                          required
                        />
                        <TextField
                          label="Accepted unit cost (cents)"
                          name="acceptedUnitCostCents"
                          type="number"
                          min="0"
                          step="1"
                          required
                        />
                        <TextField
                          label="Rejected quantity"
                          name="quantityRejected"
                          inputMode="decimal"
                          defaultValue="0"
                        />
                        <EnumField
                          label="Rejection reason"
                          name="rejectionReason"
                          values={[
                            { value: "none", label: "None" },
                            { value: "damaged", label: "Damaged" },
                            { value: "expired", label: "Expired" },
                            { value: "wrong_item", label: "Wrong item" },
                            { value: "overage", label: "Overage" },
                            { value: "quality", label: "Quality" },
                          ]}
                        />
                        <TextField label="Lot number" name="lotNumber" />
                        <TextField label="Expiry (ISO)" name="expiresAt" />
                        <TextField label="Discrepancy notes" name="discrepancyNotes" />
                        <TextField label="Line notes" name="lineNotes" />
                      </FormGrid>
                    </ActionPanel>
                  </PanelGrid>
                </>
              ),
            },
            {
              id: "vendors",
              label: "Vendors",
              count: vendors.length,
              content: (
                <>
                  <TableSection
                    title={state.vendorSearch ? "Matching vendors" : "Active vendors"}
                    count={vendors.length}
                    empty={state.vendorSearch ? "No matching vendor" : "No vendors yet"}
                    head={
                      <>
                        <Th>Vendor #</Th>
                        <Th>Vendor</Th>
                      </>
                    }
                  >
                    {vendors.map((vendor) => (
                      <Tr key={vendor.id}>
                        <Td className={monoCellClass}>{vendor.detail || "—"}</Td>
                        <Td>
                          <Link className={cellLinkClass} href={`/dashboard/platform/vendors/${vendor.id}${q}`}>
                            {vendor.label}
                          </Link>
                        </Td>
                      </Tr>
                    ))}
                  </TableSection>
                  <FormDisclosure summary="Add a vendor or map an item" defaultOpen={!vendors.length || vendorLookup}>
                  <div className="grid min-w-0 gap-4 lg:grid-cols-2 2xl:grid-cols-3">
                    <LookupForm
                      action={path}
                      keep={{ businessId: projection.businessId, storeId: projection.storeId, variantSearch: state.variantSearch, vendorItemSearch: state.vendorItemSearch, purchaseOrderLineSearch: state.purchaseOrderLineSearch, purchaseOrderSearch: state.purchaseOrderSearch }}
                      name="vendorSearch"
                      label="Vendor"
                      placeholder="Name or vendor number"
                      defaultValue={state.vendorSearch}
                      submit="Find"
                      empty={state.vendorSearch && !controls.vendors?.length ? "No matching vendor" : false}
                    />
                    <LookupForm
                      action={path}
                      keep={{ businessId: projection.businessId, storeId: projection.storeId, vendorItemSearch: state.vendorItemSearch, vendorSearch: state.vendorSearch, purchaseOrderLineSearch: state.purchaseOrderLineSearch, purchaseOrderSearch: state.purchaseOrderSearch }}
                      name="variantSearch"
                      label="Item"
                      placeholder="Name or SKU"
                      defaultValue={state.variantSearch}
                      submit="Find"
                      empty={noMatch(state.variantSearch, controls.productVariants, "No matching item")}
                    />
                    <LookupForm
                      action={path}
                      keep={{ businessId: projection.businessId, storeId: projection.storeId, variantSearch: state.variantSearch, vendorSearch: state.vendorSearch, purchaseOrderLineSearch: state.purchaseOrderLineSearch, purchaseOrderSearch: state.purchaseOrderSearch }}
                      name="vendorItemSearch"
                      label="Vendor item"
                      placeholder="Supplier SKU"
                      defaultValue={state.vendorItemSearch}
                      submit="Find"
                      empty={noMatch(state.vendorItemSearch, controls.vendorItems, "No vendor item with that SKU")}
                    />
                  </div>
                  <PanelGrid>
                    <ActionPanel title="Configure vendor">
                      <FormGrid action={configureVendorAction} submit="Save vendor">
                        <HiddenScope projection={projection} returnPath={path} />
                        <TextField label="Vendor name" name="name" required />
                        <TextField label="Vendor number" name="vendorNumber" required />
                        <EnumField
                          label="Payment terms"
                          name="paymentTerms"
                          defaultValue="net_30"
                          values={[
                            { value: "cod", label: "COD" },
                            { value: "net_7", label: "Net 7" },
                            { value: "net_15", label: "Net 15" },
                            { value: "net_30", label: "Net 30" },
                            { value: "net_60", label: "Net 60" },
                            { value: "prepaid", label: "Prepaid" },
                          ]}
                        />
                        <TextField label="Contact" name="contactName" />
                        <TextField label="Email" name="email" type="email" />
                        <TextField label="Phone" name="phone" />
                        <TextField
                          label="Lead time (days)"
                          name="leadTimeDays"
                          type="number"
                          min="0"
                          step="1"
                          defaultValue="0"
                        />
                        <TextField
                          label="Minimum order (cents)"
                          name="minimumOrderCents"
                          type="number"
                          min="0"
                          step="1"
                          defaultValue="0"
                        />
                      </FormGrid>
                    </ActionPanel>
                    <ActionPanel title="Map vendor item">
                      <FormGrid
                        action={configureVendorItemAction}
                        submit="Save vendor item"
                      >
                        <HiddenScope projection={projection} returnPath={path} />
                        <SelectField
                          label="Vendor"
                          name="vendorId"
                          options={controls.vendors ?? []}
                        />
                        <SelectField
                          label="Product variant"
                          name="variantId"
                          options={controls.productVariants ?? []}
                        />
                        <TextField label="Vendor SKU" name="vendorSku" required />
                        <TextField
                          label="Case-pack quantity"
                          name="casePackQuantity"
                          inputMode="decimal"
                          defaultValue="1"
                          required
                        />
                        <TextField
                          label="Units per case"
                          name="unitsPerCase"
                          type="number"
                          min="1"
                          step="1"
                          defaultValue="1"
                          required
                        />
                        <TextField
                          label="Unit cost (cents)"
                          name="unitCostCents"
                          type="number"
                          min="0"
                          step="1"
                          required
                        />
                        <TextField
                          label="Lead time (days)"
                          name="leadTimeDays"
                          type="number"
                          min="0"
                          step="1"
                          defaultValue="0"
                        />
                      </FormGrid>
                    </ActionPanel>
                  </PanelGrid>
                  </FormDisclosure>
                </>
              ),
            },
          ]}
        />
      ) : null}
    </PlatformPage>
  );
}
