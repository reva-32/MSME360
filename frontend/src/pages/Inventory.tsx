import { useCallback, useEffect, useRef, useState } from "react";
import { AppLayout } from "@/components/AppLayout";
import { GlassCard } from "@/components/ui/glass-card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { apiFetch } from "@/lib/api";
import { toast } from "sonner";
import { FileUp, RefreshCw, Sheet, Package, AlertTriangle, Boxes } from "lucide-react";

type Item = { _id: string; name: string; sku?: string | null; brand?: string | null; variant?: string | null; unit?: string; availableStock: number; reservedStock?: number; reorderLevel?: number | null; price: number };
type InventoryResult = { success: boolean; data: Item[] };
export default function InventoryPage() {
  const [items,setItems]=useState<Item[]>([]),[loading,setLoading]=useState(true),[importing,setImporting]=useState(false);
  const [sheetId,setSheetId]=useState(""),[sheetConfigured,setSheetConfigured]=useState(false),[sheetConnected,setSheetConnected]=useState(false);
  const [saving,setSaving]=useState(false),[syncing,setSyncing]=useState("");
  const [sheetLastSynced,setSheetLastSynced]=useState<string|null>(null);
  const [sheetConflict,setSheetConflict]=useState(false);
  const [edits,setEdits]=useState<Record<string,{stock:string;price:string;reorder:string}>>({});
  const fileRef=useRef<HTMLInputElement>(null);
  const load=useCallback(async()=>{
    setLoading(true);
    const [inventory,sheets]=await Promise.all([apiFetch<InventoryResult>("/inventory"),apiFetch<any>("/inventory/sheets/status")]);
    if(inventory.data?.success)setItems(inventory.data.data||[]);
    if(sheets.data){setSheetConfigured(!!sheets.data.configured);setSheetConnected(!!sheets.data.connected);setSheetId(sheets.data.spreadsheetId||"");setSheetLastSynced(sheets.data.lastSyncedAt||null);}
    setLoading(false);
  },[]);
  useEffect(()=>{void load();},[load]);
  const importCsv=async(file?:File)=>{
    if(!file)return;if(!file.name.toLowerCase().endsWith(".csv")){toast.error("Choose a CSV file.");return;}
    setImporting(true);try{const csv=await file.text();const r=await apiFetch<any>("/inventory/import",{method:"POST",body:JSON.stringify({csv})});
      if(r.error)toast.error(r.error);else{toast.success(`Imported ${r.data?.total||0} products (${r.data?.created||0} new, ${r.data?.updated||0} updated).`);if(r.data?.sheetsSync?.error){toast.error(`Google Sheets needs attention: ${r.data.sheetsSync.error}`);if(r.data.sheetsSync.error.toLowerCase().includes("both mongodb inventory")&&r.data.sheetsSync.error.toLowerCase().includes("google sheets"))setSheetConflict(true);}await load();}
    }finally{setImporting(false);if(fileRef.current)fileRef.current.value="";}
  };
  const connect=async()=>{setSaving(true);const r=await apiFetch<any>("/inventory/sheets/connect",{method:"PUT",body:JSON.stringify({spreadsheetId:sheetId})});if(r.error)toast.error(r.error);else{toast.success("Google Sheet connected.");await load();}setSaving(false);};
  const saveItem=async(item:Item)=>{
    const draft=edits[item._id]||{stock:String(item.availableStock),price:String(item.price||0),reorder:item.reorderLevel==null?"":String(item.reorderLevel)};
    const result=await apiFetch<any>(`/inventory/${item._id}`,{method:"PATCH",body:JSON.stringify({availableStock:Number(draft.stock),price:Number(draft.price),reorderLevel:draft.reorder===""?null:Number(draft.reorder)})});
    if(result.error)toast.error(result.error);else{toast.success("Inventory updated.");if(result.data?.sheetsSync?.error){toast.error(`Google Sheets needs attention: ${result.data.sheetsSync.error}`);if(result.data.sheetsSync.error.toLowerCase().includes("both mongodb inventory")&&result.data.sheetsSync.error.toLowerCase().includes("google sheets"))setSheetConflict(true);}setEdits(current=>{const next={...current};delete next[item._id];return next;});await load();}
  };
  const sync=async(direction:"push"|"pull",resolveConflict=false)=>{setSyncing(direction);const r=await apiFetch<any>(`/inventory/sheets/${direction}`,{method:"POST",body:JSON.stringify({resolveConflict})});if(r.error){toast.error(r.error);if(r.error.toLowerCase().includes("both mongodb inventory")&&r.error.toLowerCase().includes("google sheets"))setSheetConflict(true);}else{toast.success(resolveConflict?(direction==="push"?"App inventory published; conflict resolved.":"Sheet inventory imported; conflict resolved."):(direction==="push"?"Inventory pushed to Sheets.":"Inventory imported from Sheets."));setSheetConflict(false);await load();}setSyncing("");};
  const low=items.filter(i=>i.reorderLevel!=null&&i.availableStock<=Number(i.reorderLevel)).length;
  const out=items.filter(i=>i.availableStock<=0).length;
  return <AppLayout title="Inventory"><div className="mx-auto max-w-6xl space-y-6 pb-10">
    <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between"><div><p className="text-xs font-semibold uppercase tracking-widest text-primary/80">Business operations</p><h1 className="mt-1 text-2xl font-bold">Inventory</h1><p className="mt-1 text-sm text-muted-foreground">Manage products, stock levels, reorder points and spreadsheet sync.</p></div>
      <div className="flex gap-2"><input ref={fileRef} type="file" accept=".csv,text/csv" className="hidden" onChange={e=>void importCsv(e.target.files?.[0])}/><Button variant="outline" onClick={()=>fileRef.current?.click()} disabled={importing}><FileUp className="mr-2 h-4 w-4"/>{importing?"Importing…":"Import CSV"}</Button><Button variant="outline" onClick={()=>void load()} disabled={loading}><RefreshCw className="mr-2 h-4 w-4"/>Refresh</Button></div>
    </div>
    <div className="grid gap-3 sm:grid-cols-3"><GlassCard className="p-4"><div className="flex items-center gap-2 text-sm text-muted-foreground"><Boxes className="h-4 w-4"/>Products</div><p className="mt-2 text-2xl font-bold">{items.length}</p></GlassCard><GlassCard className="p-4"><div className="flex items-center gap-2 text-sm text-muted-foreground"><AlertTriangle className="h-4 w-4"/>Low stock</div><p className="mt-2 text-2xl font-bold">{low}</p></GlassCard><GlassCard className="p-4"><div className="flex items-center gap-2 text-sm text-muted-foreground"><Package className="h-4 w-4"/>Out of stock</div><p className="mt-2 text-2xl font-bold">{out}</p></GlassCard></div>
    <GlassCard className="space-y-4 p-5"><div className="flex items-center justify-between gap-3"><div><h2 className="font-semibold flex items-center gap-2"><Sheet className="h-4 w-4"/>Google Sheets</h2><p className="text-sm text-muted-foreground">Connect a sheet to import and publish inventory.</p></div><Badge variant={sheetConnected?"default":"secondary"}>{sheetConnected?"Connected":"Not connected"}</Badge></div>
      {!sheetConfigured&&<p className="rounded-lg bg-amber-50 p-3 text-sm text-amber-800">Sheets service credentials are not configured. Add GOOGLE_CLIENT_EMAIL and GOOGLE_PRIVATE_KEY to the backend environment.</p>}
      <div className="flex flex-col gap-2 sm:flex-row"><Input value={sheetId} onChange={e=>setSheetId(e.target.value)} placeholder="Google spreadsheet ID"/><Button onClick={()=>void connect()} disabled={!sheetConfigured||!sheetId.trim()||saving}>{saving?"Connecting…":"Connect sheet"}</Button></div>
      {sheetConnected&&<div className="flex gap-2"><Button variant="outline" onClick={()=>void sync("pull")} disabled={!!syncing}>{syncing==="pull"?"Importing…":"Pull from Sheets"}</Button><Button onClick={()=>void sync("push")} disabled={!!syncing}>{syncing==="push"?"Pushing…":"Push to Sheets"}</Button></div>}
      {sheetConflict&&<div className="rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900"><p className="font-semibold">Both copies changed since the last sync.</p><p className="mt-1 text-xs">Choose which copy should become the source of truth. This overwrites the other copy and updates the sync baseline.</p><div className="mt-2 flex flex-wrap gap-2"><Button size="sm" onClick={()=>void sync("push",true)} disabled={!!syncing}>Use app inventory</Button><Button size="sm" variant="outline" onClick={()=>void sync("pull",true)} disabled={!!syncing}>Use Google Sheets</Button></div></div>}
      <p className="text-xs text-muted-foreground">Enable Google Sheets API in Google Cloud and share the spreadsheet with the service-account email as Editor. MongoDB remains the system of record. Two-sided edits are detected and blocked instead of silently overwriting data.</p>{sheetLastSynced&&<p className="text-xs text-muted-foreground">Last successful sync: {new Date(sheetLastSynced).toLocaleString()}</p>}
    </GlassCard>
    <GlassCard hover={false} className="overflow-hidden p-0"><div className="border-b p-4"><h2 className="font-semibold">Product catalogue</h2><p className="text-sm text-muted-foreground">Import CSV to give the agent business-specific product and stock knowledge.</p></div>
      {loading?<p className="p-8 text-sm text-muted-foreground">Loading inventory…</p>:items.length===0?<div className="p-10 text-center"><Package className="mx-auto h-8 w-8 text-muted-foreground"/><p className="mt-3 font-medium">No inventory yet</p><p className="mt-1 text-sm text-muted-foreground">Import a CSV to get started.</p></div>:
      <div className="overflow-x-auto"><table className="w-full text-sm"><thead className="bg-muted/40 text-left"><tr>{["Product","SKU","Stock","Reserved","Reorder at","Price","Status"].map(x=><th className="p-3" key={x}>{x}</th>)}</tr></thead><tbody>{items.map(i=><tr key={i._id} className="border-t"><td className="p-3 font-medium">{i.name}<div className="text-xs text-muted-foreground">{[i.brand,i.variant].filter(Boolean).join(" · ")}</div></td><td className="p-3">{i.sku||"—"}</td><td className="p-3"><Input aria-label={`Stock for ${i.name}`} className="h-8 w-24" type="number" min="0" value={edits[i._id]?.stock??String(i.availableStock)} onChange={e=>setEdits(current=>({...current,[i._id]:{stock:e.target.value,price:current[i._id]?.price??String(i.price||0),reorder:current[i._id]?.reorder??(i.reorderLevel==null?"":String(i.reorderLevel))}}))}/></td><td className="p-3">{i.reservedStock||0}</td><td className="p-3"><Input aria-label={`Reorder level for ${i.name}`} className="h-8 w-20" type="number" min="0" value={edits[i._id]?.reorder??(i.reorderLevel==null?"":String(i.reorderLevel))} onChange={e=>setEdits(current=>({...current,[i._id]:{stock:current[i._id]?.stock??String(i.availableStock),price:current[i._id]?.price??String(i.price||0),reorder:e.target.value}}))}/></td><td className="p-3"><Input aria-label={`Price for ${i.name}`} className="h-8 w-28" type="number" min="0" value={edits[i._id]?.price??String(i.price||0)} onChange={e=>setEdits(current=>({...current,[i._id]:{stock:current[i._id]?.stock??String(i.availableStock),price:e.target.value,reorder:current[i._id]?.reorder??(i.reorderLevel==null?"":String(i.reorderLevel))}}))}/></td><td className="p-3"><div className="flex flex-col items-start gap-2">{i.availableStock<=0?<Badge variant="destructive">Out of stock</Badge>:i.reorderLevel!=null&&i.availableStock<=i.reorderLevel?<Badge variant="secondary">Low stock</Badge>:<Badge variant="outline">In stock</Badge>}<Button size="sm" variant="outline" onClick={()=>void saveItem(i)}>Save</Button></div></td></tr>)}</tbody></table></div>}
    </GlassCard>
  </div></AppLayout>;
}
