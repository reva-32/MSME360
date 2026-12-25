import { useCallback, useEffect, useState } from "react";
import { AppLayout } from "@/components/AppLayout";
import { GlassCard } from "@/components/ui/glass-card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { apiFetch } from "@/lib/api";
import { toast } from "sonner";
import { RefreshCw, ShoppingCart, Truck, PackageCheck, AlertTriangle, ClipboardList } from "lucide-react";

type OrderItem = {
  _id?: string;
  productName: string;
  inventoryId?: string | null;
  sku?: string | null;
  quantityRequested: number;
  unit?: string;
  availableStockAtProposal?: number | null;
  stockStatus?: "available" | "shortage" | "unmatched";
};
type Tracking = { carrier?: string | null; trackingNumber?: string | null; trackingUrl?: string | null; status?: string; estimatedDelivery?: string | null; events?: Array<{ status: string; note?: string; at?: string }> };
type TrackingDraft = { carrier: string; trackingNumber: string; trackingUrl: string; status: string; estimatedDelivery: string; note: string };
type Order = {
  _id: string;
  status: "proposed" | "confirmed" | "fulfilled" | "cancelled";
  items: OrderItem[];
  totalQuantity: number;
  recipientName?: string | null;
  recipientEmail?: string | null;
  requestedDeliveryDate?: string | null;
  proposedAt?: string;
  history?: Array<{ action: string; note?: string; at?: string }>;
  shipmentTracking?: Tracking;
};
type PurchaseRequest = {
  _id: string;
  orderId?: string | null;
  inventoryId: string;
  vendorItemId?: string | null;
  quantityRequested: number;
  status: "proposed" | "approved" | "received" | "cancelled";
  reason?: string;
  createdAt?: string;
  receivedAt?: string | null;
  supplierTracking?: Tracking;
};
type InventoryOption = { _id: string; name: string; sku?: string | null; availableStock: number };
type ApiList<T> = { success: boolean; data: T[] };

const statusVariant = (status: string) => {
  if (status === "confirmed" || status === "approved" || status === "received" || status === "fulfilled") return "default" as const;
  if (status === "cancelled") return "destructive" as const;
  return "secondary" as const;
};

export default function OrdersPage() {
  const [orders, setOrders] = useState<Order[]>([]);
  const [requests, setRequests] = useState<PurchaseRequest[]>([]);
  const [inventoryOptions, setInventoryOptions] = useState<InventoryOption[]>([]);
  const [matchSelection, setMatchSelection] = useState<Record<string, string>>({});
  const [trackingDrafts, setTrackingDrafts] = useState<Record<string, TrackingDraft>>({});
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [orderResult, requestResult, inventoryResult] = await Promise.all([
        apiFetch<ApiList<Order>>("/orders"),
        apiFetch<ApiList<PurchaseRequest>>("/orders/purchase-requests"),
        apiFetch<ApiList<InventoryOption>>("/inventory"),
      ]);
      if (orderResult.error) toast.error(orderResult.error);
      else setOrders(orderResult.data?.data || []);
      if (requestResult.error) toast.error(requestResult.error);
      else setRequests(requestResult.data?.data || []);
      if (!inventoryResult.error) setInventoryOptions(inventoryResult.data?.data || []);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  const act = async (key: string, path: string, success: string) => {
    setBusy(key);
    try {
      const result = await apiFetch<any>(path, { method: "POST", body: JSON.stringify({}) });
      if (result.error) toast.error(result.error);
      else { toast.success(success); await load(); }
    } finally {
      setBusy(null);
    }
  };

  const saveMatches = async (order: Order) => {
    const items = order.items.map((item, index) => ({
      productName: item.productName,
      sku: item.sku || null,
      quantityRequested: item.quantityRequested,
      unit: item.unit || "pcs",
      inventoryId: matchSelection[`${order._id}:${index}`] || item.inventoryId || null,
    }));
    if (items.some((item) => !item.inventoryId)) {
      toast.error("Match every product to an inventory item before saving.");
      return;
    }
    setBusy(`match-${order._id}`);
    try {
      const result = await apiFetch<any>(`/orders/${order._id}`, {
        method: "PATCH",
        body: JSON.stringify({ items }),
      });
      if (result.error) toast.error(result.error);
      else {
        toast.success("Inventory matches saved.");
        setMatchSelection((current) => {
          const next = { ...current };
          Object.keys(next).filter((key) => key.startsWith(`${order._id}:`)).forEach((key) => delete next[key]);
          return next;
        });
        await load();
      }
    } finally {
      setBusy(null);
    }
  };

  const trackingDraft = (key: string, current?: Tracking): TrackingDraft => trackingDrafts[key] || ({
    carrier: current?.carrier || "",
    trackingNumber: current?.trackingNumber || "",
    trackingUrl: current?.trackingUrl || "",
    status: current?.status || "not_shipped",
    estimatedDelivery: current?.estimatedDelivery ? String(current.estimatedDelivery).slice(0, 10) : "",
    note: "",
  });

  const changeTracking = (key: string, current: Tracking | undefined, field: keyof TrackingDraft, value: string) => {
    const base = trackingDraft(key, current);
    setTrackingDrafts((all) => ({ ...all, [key]: { ...base, [field]: value } }));
  };

  const saveTracking = async (kind: "order" | "supplier", id: string, current?: Tracking) => {
    const key = `${kind}:${id}`;
    const draft = trackingDraft(key, current);
    setBusy(`tracking-${key}`);
    try {
      const path = kind === "order" ? `/orders/${id}/shipment` : `/orders/purchase-requests/${id}/shipment`;
      const result = await apiFetch<any>(path, {
        method: "PATCH",
        body: JSON.stringify({ ...draft, estimatedDelivery: draft.estimatedDelivery || null }),
      });
      if (result.error) toast.error(result.error);
      else {
        toast.success("Tracking details saved.");
        setTrackingDrafts((all) => { const next = { ...all }; delete next[key]; return next; });
        await load();
      }
    } finally {
      setBusy(null);
    }
  };

  const trackingEditor = (kind: "order" | "supplier", id: string, current?: Tracking) => {
    const key = `${kind}:${id}`;
    const draft = trackingDraft(key, current);
    const fieldClass = "h-9 min-w-0 rounded-md border bg-background px-2 text-xs";
    return (
      <div className="mt-3 space-y-2 rounded-lg border bg-muted/20 p-3">
        <p className="text-xs font-semibold">{kind === "order" ? "Customer shipment" : "Supplier shipment"}</p>
        <div className="grid gap-2 sm:grid-cols-2">
          <input className={fieldClass} placeholder="Carrier (e.g. Delhivery)" aria-label="Carrier" value={draft.carrier} onChange={(e) => changeTracking(key, current, "carrier", e.target.value)} />
          <input className={fieldClass} placeholder="Tracking / AWB number" aria-label="Tracking number" value={draft.trackingNumber} onChange={(e) => changeTracking(key, current, "trackingNumber", e.target.value)} />
          <input className={fieldClass} placeholder="Tracking URL (https://…)" aria-label="Tracking URL" value={draft.trackingUrl} onChange={(e) => changeTracking(key, current, "trackingUrl", e.target.value)} />
          <select className={fieldClass} aria-label="Shipment status" value={draft.status} onChange={(e) => changeTracking(key, current, "status", e.target.value)}>
            {["not_shipped","label_created","picked_up","in_transit","out_for_delivery","delivered","exception"].map((status) => <option key={status} value={status}>{status.replaceAll("_", " ")}</option>)}
          </select>
          <input className={fieldClass} type="date" aria-label="Estimated delivery" value={draft.estimatedDelivery} onChange={(e) => changeTracking(key, current, "estimatedDelivery", e.target.value)} />
          <input className={fieldClass} placeholder="Update note (optional)" aria-label="Tracking note" value={draft.note} onChange={(e) => changeTracking(key, current, "note", e.target.value)} />
        </div>
        <div className="flex items-center justify-between gap-2">
          {current?.trackingUrl ? <a className="text-xs text-primary underline" href={current.trackingUrl} target="_blank" rel="noreferrer">Open tracking page</a> : <span className="text-xs text-muted-foreground">Owner-updated tracking; carrier API polling is not connected.</span>}
          <Button size="sm" variant="outline" onClick={() => void saveTracking(kind, id, current)} disabled={busy !== null}>
            {busy === `tracking-${key}` ? "Saving…" : "Save tracking"}
          </Button>
        </div>
        {current?.events?.length ? <div className="space-y-1 border-t pt-2">{current.events.slice(-3).reverse().map((event, index) => <p key={`${event.at || index}-${index}`} className="text-[11px] text-muted-foreground"><span className="font-medium text-foreground">{event.status.replaceAll("_", " ")}</span>{event.note ? ` · ${event.note}` : ""}{event.at ? ` · ${new Date(event.at).toLocaleString()}` : ""}</p>)}</div> : null}
      </div>
    );
  };

  const orderLabel = (order: Order) => order.recipientName || order.recipientEmail || `Order ${order._id.slice(-6)}`;

  return (
    <AppLayout>
      <div className="mx-auto w-full max-w-6xl space-y-6 p-4 md:p-8">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <div className="flex items-center gap-2">
              <ShoppingCart className="h-6 w-6 text-primary" />
              <h1 className="text-2xl font-semibold tracking-tight">Orders & Procurement</h1>
            </div>
            <p className="mt-1 text-sm text-muted-foreground">Review AI-extracted customer requests, match products, approve stock changes and track supplier receipts.</p>
          </div>
          <Button variant="outline" onClick={() => void load()} disabled={loading}>
            <RefreshCw className={`mr-2 h-4 w-4 ${loading ? "animate-spin" : ""}`} /> Refresh
          </Button>
        </div>

        <section className="space-y-3">
          <div className="flex items-center gap-2"><ClipboardList className="h-5 w-5" /><h2 className="text-lg font-semibold">AI order proposals</h2><Badge variant="secondary">{orders.length}</Badge></div>
          {loading ? <GlassCard className="p-8 text-sm text-muted-foreground">Loading orders…</GlassCard> : orders.length === 0 ? (
            <GlassCard className="p-8 text-center">
              <ShoppingCart className="mx-auto h-8 w-8 text-muted-foreground" />
              <p className="mt-3 font-medium">No proposed orders yet</p>
              <p className="mt-1 text-sm text-muted-foreground">Complete order messages appear here as proposals after AI analysis. Nothing is accepted or deducted until you approve it.</p>
            </GlassCard>
          ) : orders.map((order) => (
            <GlassCard key={order._id} className="space-y-4 p-4 md:p-5">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div>
                  <p className="font-semibold">{orderLabel(order)}</p>
                  <p className="text-xs text-muted-foreground">{order.recipientEmail || order._id} {order.requestedDeliveryDate ? ` · Requested delivery ${order.requestedDeliveryDate}` : ""}</p>
                </div>
                <Badge variant={statusVariant(order.status)}>{order.status}</Badge>
              </div>
              <div className="overflow-x-auto">
                <table className="w-full min-w-[520px] text-sm">
                  <thead><tr className="border-b text-left text-muted-foreground"><th className="py-2">Product</th><th>Requested</th><th>Stock at proposal</th><th>Match</th></tr></thead>
                  <tbody>{order.items.map((item, index) => (
                    <tr key={item._id || `${item.sku || item.productName}-${index}`} className="border-b last:border-0">
                      <td className="py-2"><span className="font-medium">{item.productName}</span>{item.sku ? <span className="ml-2 text-xs text-muted-foreground">{item.sku}</span> : null}</td>
                      <td>{item.quantityRequested} {item.unit || "pcs"}</td>
                      <td>{item.availableStockAtProposal == null ? "—" : item.availableStockAtProposal}</td>
                      <td>{item.stockStatus === "unmatched" ? (
                        <select
                          aria-label={`Match ${item.productName} to inventory`}
                          className="h-9 max-w-[240px] rounded-md border bg-background px-2 text-xs"
                          value={matchSelection[`${order._id}:${index}`] || ""}
                          onChange={(event) => setMatchSelection((current) => ({ ...current, [`${order._id}:${index}`]: event.target.value }))}
                        >
                          <option value="">Select inventory item…</option>
                          {inventoryOptions.map((option) => <option key={option._id} value={option._id}>{option.name}{option.sku ? ` · ${option.sku}` : ""} ({option.availableStock} available)</option>)}
                        </select>
                      ) : item.stockStatus === "available" ? <Badge variant="outline">Available</Badge> : <Badge variant="destructive">Shortage</Badge>}</td>
                    </tr>
                  ))}</tbody>
                </table>
              </div>
              {order.status === "confirmed" || order.status === "fulfilled" ? trackingEditor("order", order._id, order.shipmentTracking) : null}
              {order.status === "proposed" ? (
                <div className="flex flex-wrap gap-2">
                  {order.items.some((item) => item.stockStatus === "unmatched") ? (
                    <Button size="sm" variant="outline" onClick={() => void saveMatches(order)} disabled={busy !== null || order.items.some((item, index) => item.stockStatus === "unmatched" && !matchSelection[`${order._id}:${index}`])}>
                      {busy === `match-${order._id}` ? "Saving…" : "Save product matches"}
                    </Button>
                  ) : null}
                  <Button size="sm" onClick={() => void act(`confirm-${order._id}`, `/orders/${order._id}/confirm`, "Order approved and stock deducted.")} disabled={busy !== null || order.items.some((item) => item.stockStatus === "unmatched")}>
                    {busy === `confirm-${order._id}` ? "Approving…" : "Approve order"}
                  </Button>
                  <Button size="sm" variant="outline" onClick={() => void act(`procure-${order._id}`, `/orders/${order._id}/generate-purchase-request`, "Procurement plan generated.")} disabled={busy !== null}>
                    <Truck className="mr-2 h-4 w-4" /> Plan procurement
                  </Button>
                  <Button size="sm" variant="ghost" onClick={() => void act(`cancel-${order._id}`, `/orders/${order._id}/cancel`, "Order proposal cancelled.")} disabled={busy !== null}>Reject</Button>
                </div>
              ) : order.status === "confirmed" ? (
                <Button size="sm" onClick={() => void act(`fulfill-${order._id}`, `/orders/${order._id}/fulfill`, "Order marked fulfilled.")} disabled={busy !== null}>Mark fulfilled</Button>
              ) : null}
            </GlassCard>
          ))}
        </section>

        <section className="space-y-3">
          <div className="flex items-center gap-2"><PackageCheck className="h-5 w-5" /><h2 className="text-lg font-semibold">Supplier purchase requests</h2><Badge variant="secondary">{requests.length}</Badge></div>
          {requests.length === 0 ? (
            <GlassCard className="p-6 text-sm text-muted-foreground">No supplier requests yet. Use “Plan procurement” on an order with a stock shortage.</GlassCard>
          ) : requests.map((request) => (
            <GlassCard key={request._id} className="flex flex-wrap items-center justify-between gap-3 p-4">
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-2"><span className="font-medium">Purchase request {request._id.slice(-6)}</span><Badge variant={statusVariant(request.status)}>{request.status}</Badge></div>
                <p className="mt-1 text-sm text-muted-foreground">Quantity: {request.quantityRequested} · Supplier item: {request.vendorItemId ? String(request.vendorItemId).slice(-6) : "Not assigned"}</p>
                {request.reason ? <p className="mt-1 text-xs text-muted-foreground">{request.reason}</p> : null}
                {request.receivedAt ? <p className="mt-1 text-xs text-muted-foreground">Received {new Date(request.receivedAt).toLocaleString()}</p> : null}
              </div>
              {request.status === "approved" || request.status === "received" ? trackingEditor("supplier", request._id, request.supplierTracking) : null}
              <div className="flex flex-wrap gap-2">
                {request.status === "proposed" ? <>
                  <Button size="sm" onClick={() => void act(`approve-pr-${request._id}`, `/orders/purchase-requests/${request._id}/approve`, "Purchase request approved.")} disabled={busy !== null || !request.vendorItemId}>Approve</Button>
                  <Button size="sm" variant="outline" onClick={() => void act(`reject-pr-${request._id}`, `/orders/purchase-requests/${request._id}/reject`, "Purchase request rejected.")} disabled={busy !== null}>Reject</Button>
                </> : request.status === "approved" ? (
                  <Button size="sm" onClick={() => void act(`receive-pr-${request._id}`, `/orders/purchase-requests/${request._id}/receive`, "Goods received and stock updated.")} disabled={busy !== null}>
                    <PackageCheck className="mr-2 h-4 w-4" /> Mark goods received
                  </Button>
                ) : null}
              </div>
            </GlassCard>
          ))}
        </section>

        <p className="flex items-start gap-2 text-xs text-muted-foreground"><AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />Supplier delivery and customer shipment tracking are manual at this stage. Mark goods received only after physically checking the delivery.</p>
      </div>
    </AppLayout>
  );
}
