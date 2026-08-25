import express from "express";
import multer from "multer";
import { PDFDocument, StandardFonts, rgb } from "pdf-lib";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import dns from "node:dns/promises";
import net from "node:net";

const require = createRequire(import.meta.url);
const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
const workerPath = require.resolve("pdfjs-dist/legacy/build/pdf.worker.mjs");
pdfjs.GlobalWorkerOptions.workerSrc = pathToFileURL(workerPath).href;

const app = express();
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024 } });
const PORT = process.env.PORT || 10000;

const MAX_SKU_ROWS = 5;
const FONT_SIZE = 25;
const LINE_HEIGHT = 36;
const MAX_URL_BYTES = 10 * 1024 * 1024;

app.use(express.static("public"));

function isPrivateIp(ip) {
  if (!net.isIP(ip)) return false;
  if (ip === "::1") return true;
  if (ip.startsWith("fc") || ip.startsWith("fd") || ip.startsWith("fe80:")) return true;
  if (net.isIPv4(ip)) {
    const p = ip.split(".").map(Number);
    if (p[0] === 10 || p[0] === 127 || p[0] === 0) return true;
    if (p[0] === 169 && p[1] === 254) return true;
    if (p[0] === 172 && p[1] >= 16 && p[1] <= 31) return true;
    if (p[0] === 192 && p[1] === 168) return true;
  }
  return false;
}

async function assertPublicUrl(raw) {
  let u;
  try { u = new URL(raw); } catch { throw new Error("PDF 链接格式不正确。"); }
  if (!["http:", "https:"].includes(u.protocol)) throw new Error("只支持 http/https PDF 链接。");
  if (u.hostname === "localhost" || u.hostname.endsWith(".local")) throw new Error("不支持本地或内网链接。");
  const resolved = await dns.lookup(u.hostname, { all: true });
  if (!resolved.length || resolved.some(r => isPrivateIp(r.address))) throw new Error("出于安全原因，不支持内网或本地地址。");
  return u;
}

async function getPdfBytes(req) {
  if (req.file?.buffer?.length) return new Uint8Array(req.file.buffer);
  const rawUrl = String(req.body?.url || "").trim();
  if (!rawUrl) throw new Error("请提供 PDF 链接或上传 PDF。");

  const u = await assertPublicUrl(rawUrl);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20000);
  try {
    const res = await fetch(u, { redirect: "follow", signal: controller.signal, headers: { "User-Agent": "Packing-Slip-SKU-Enlarger/2.0" }});
    if (!res.ok) throw new Error(`无法下载 PDF（HTTP ${res.status}）。`);
    const len = Number(res.headers.get("content-length") || "0");
    if (len > MAX_URL_BYTES) throw new Error("PDF 过大，当前限制 10 MB。");
    const buf = new Uint8Array(await res.arrayBuffer());
    if (buf.length > MAX_URL_BYTES) throw new Error("PDF 过大，当前限制 10 MB。");
    if (String.fromCharCode(...buf.slice(0,4)) !== "%PDF") throw new Error("这个链接返回的不是 PDF 文件。");
    return buf;
  } finally { clearTimeout(timer); }
}

function groupLines(items) {
  const arr = items.filter(it => typeof it?.str === "string" && it.str.trim()).map(it => ({
    str: it.str.trim(), x: Number(it.transform?.[4] || 0), y: Number(it.transform?.[5] || 0)
  })).sort((a,b)=>(b.y-a.y)||(a.x-b.x));

  const lines = [];
  for (const item of arr) {
    let line = lines.find(l => Math.abs(l.y-item.y) <= 1.8);
    if (!line) { line = { y:item.y, items:[] }; lines.push(line); }
    line.items.push(item);
  }
  for (const line of lines) {
    line.items.sort((a,b)=>a.x-b.x);
    line.text = line.items.map(i=>i.str).join(" ");
  }
  lines.sort((a,b)=>b.y-a.y);
  return lines;
}

function nearest(line, x, maxDelta) {
  let best=null, delta=Infinity;
  for (const item of line.items) {
    const d=Math.abs(item.x-x);
    if (d<delta){delta=d;best=item;}
  }
  return delta<=maxDelta ? best : null;
}

function extractRows(lines) {
  const isPacking = lines.some(l => l.text.toLowerCase().includes("packing slip"));
  if (!isPacking) return null;

  const headerIndex = lines.findIndex(line => {
    const words=line.items.map(i=>i.str);
    return words.filter(w=>w==="SKU").length>=2 && words.includes("Seller");
  });
  if (headerIndex<0) throw new Error("检测到 Packing Slip，但无法定位 SKU 表头。");

  const skuHeaders = lines[headerIndex].items.filter(i=>i.str==="SKU").sort((a,b)=>a.x-b.x);
  if (skuHeaders.length<2) throw new Error("无法定位 SKU / Seller SKU 两列。");

  const skuX=skuHeaders[0].x, sellerX=skuHeaders[1].x;
  const maxDelta=Math.max(8,Math.min(18,Math.abs(sellerX-skuX)*0.35));
  const rows=[];

  for(let i=headerIndex+1;i<lines.length;i++){
    const line=lines[i], lower=line.text.toLowerCase();
    if ((lower.includes("qty")&&lower.includes("total")) || lower.startsWith("order id:") || lower.includes("buyer id:")) break;
    const sku=nearest(line,skuX,maxDelta), seller=nearest(line,sellerX,maxDelta);
    if(!sku||!seller||sku.str==="SKU"||seller.str==="SKU") continue;
    rows.push({sku:sku.str,skuId:seller.str});
  }

  const seen=new Set(), unique=[];
  for(const row of rows){
    const key=`${row.sku}\0${row.skuId}`;
    if(!seen.has(key)){seen.add(key);unique.push(row);}
  }
  if(unique.length>MAX_SKU_ROWS) throw new Error(`某个 Packing Slip 检测到 ${unique.length} 行 SKU，超过最多 ${MAX_SKU_ROWS} 行。`);
  return unique;
}

function topToPdfY(height, top, fs){ return height-top-fs; }

function drawSkuBlock(page, rows, font) {
  if(!rows?.length) return;
  const {width,height}=page.getSize();
  const sx=width/298, sy=height/420, s=Math.min(sx,sy);
  const leftX=24*sx, rightX=158*sx, headerTop=188*sy, firstTop=222*sy;
  const fs=FONT_SIZE*s, lh=LINE_HEIGHT*sy;

  page.drawText("SKU",{x:leftX,y:topToPdfY(height,headerTop,fs),size:fs,font,color:rgb(0,0,0)});
  page.drawText("SKU ID",{x:rightX,y:topToPdfY(height,headerTop,fs),size:fs,font,color:rgb(0,0,0)});
  rows.forEach((row,i)=>{
    const top=firstTop+i*lh;
    page.drawText(String(row.sku),{x:leftX,y:topToPdfY(height,top,fs),size:fs,font,color:rgb(0,0,0)});
    page.drawText(String(row.skuId),{x:rightX,y:topToPdfY(height,top,fs),size:fs,font,color:rgb(0,0,0)});
  });
}

async function convertPdf(inputBytes) {
  const task = pdfjs.getDocument({ data: inputBytes, useSystemFonts: true, disableWorker: true });
  const source = await task.promise;

  const out = await PDFDocument.load(inputBytes);
  const font = await out.embedFont(StandardFonts.HelveticaBold);
  const pages = out.getPages();
  if(source.numPages!==pages.length) throw new Error("PDF 页数解析异常。");

  let packingPages=0;
  for(let n=1;n<=source.numPages;n++){
    const p=await source.getPage(n);
    const text=await p.getTextContent();
    const rows=extractRows(groupLines(text.items));
    if(rows!==null){ packingPages++; drawSkuBlock(pages[n-1],rows,font); }
  }
  if(!packingPages) throw new Error("没有检测到 Packing Slip 页面。");
  return await out.save();
}

app.post("/convert", upload.single("file"), async (req,res)=>{
  try{
    const bytes=await getPdfBytes(req);
    const out=await convertPdf(bytes);
    res.setHeader("Content-Type","application/pdf");
    res.setHeader("Content-Disposition",'attachment; filename="packing-slip-SKU-enlarged.pdf"');
    res.setHeader("Cache-Control","no-store");
    res.send(Buffer.from(out));
  }catch(err){
    console.error(err);
    res.status(400).json({error:err?.message || "转换失败。"});
  }
});

app.listen(PORT, "0.0.0.0", ()=>console.log(`Packing Slip SKU tool listening on ${PORT}`));
