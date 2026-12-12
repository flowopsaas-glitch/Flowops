# Parcel stickers and hardware: design

Status: research and design. Nothing in this document is built except what section 1 lists as current.

## 1. What exists today

- **Labels:** `backend/src/waybills/label.service.ts` renders one 4x6 in (288 x 432 pt) PDF per waybill, or a batch PDF with one label per page. It carries a Code128 barcode and a QR code of the tracking number, sender and recipient blocks, parcel details, a COD banner, and the tenant's colour and name.
- **Printing:** the browser prints the PDF (`frontend/src/lib/labelPrint.ts`). The PDF opens in a new tab, so staff use the normal print dialog.
- **Not present:** no per-tenant label template, no size or dpi setting, no raw printer language (ZPL or TSPL), no printer registry per branch, no print agent, no print log, no scanner setup.
- **Reusable:** `Branch` exists. `RailDevice` already stores a device credential as a SHA-256 hash and shows the plain value once. A print agent and a scanner profile should use the same pattern.

## 2. How a tenant creates a sticker

Target flow, in order:
1. **Template** (tenant admin): choose a label size (4x6, 4x8, 2.3x7.5 or A4 for a desk printer), dpi (203 or 300), barcode type (Code128 for the tracking number, QR as an option), and which blocks show (sender, recipient, COD banner, logo). Preview on the screen first.
2. **Default per branch:** each branch sets a template and a printer. A reprint defaults to the branch's template, so a label printed at the hub matches the one printed at the counter.
3. **Print:** single or bulk from Waybills, Batch Scan and the warehouse hub. Each job is recorded: who, which parcel, copies, template version, and a reason for a reprint.
4. **Reprint rule:** a reprint needs a reason and is logged. A second label for the same parcel is visible on the parcel timeline.

Shippo's guidance supports the sizes and the rules above: print at 100% ("actual size"), never "fit to page"; barcodes must be flat, away from seams and edges; a 4x6 thermal label is the common format, and the format must match the printer's paper setting. Source: [Shippo, Printer and label size best practices](https://support.goshippo.com/hc/en-us/articles/360003876372-Printer-and-Label-Size-Best-Practices); [Shippo, Troubleshooting printing problems](https://support.goshippo.com/hc/en-us/articles/203804319-Troubleshooting-Printing-Problems-in-Shippo).

### Security rule for stickers (non-negotiable)

A sticker leaves the building on the parcel, so it must carry only the tracking number. It must never carry a return token, a live-tracking token or any other capability. The QR must resolve to the public tracking page for that number, and the tracking page must not reveal more than the tracking page already does. This follows from the audit: a return link and a tracking number are separate capabilities.

## 3. Hardware: how a web platform talks to a printer

A browser cannot open a raw printer socket or write to a USB port. Research on current options:

| Route | How it works | Fit |
|---|---|---|
| Browser print dialog, sized to the label | CSS `@page` size; the user picks the printer | Works everywhere, but fragile: scaling and headers spoil barcodes. Keep as fallback |
| Zebra Browser Print (local helper) | Helper on 127.0.0.1 accepts ZPL from the page | Zebra only, Windows and macOS (no Linux build), binds ports 9100 and 9101 |
| Cloud print service (PrintNode and similar) | A client on the printer's machine pulls jobs from the cloud | Works across sites, but label data leaves the premises and it adds a recurring cost |
| Our own outbound print agent | A small signed agent on the branch machine polls the platform over HTTPS and sends RAW bytes to the USB queue or TCP 9100 | Recommended. No inbound port, so no DNS-rebinding exposure; the data stays under our control; one agent covers Zebra, TSC and generic TSPL printers |

Sources: [PrintBridge, ZPL printing from a browser (2026)](https://www.printbridge.app/blog/zpl-printing-browser); [Lorixen, Printing labels from a web app (2026)](https://lorixen.com/resources/web-app-thermal-label-printing/); [DEV, ZPL and TSPL from a web app](https://dev.to/azeem_ullah/printing-shipping-and-product-labels-from-a-web-app-zpl-and-tspl-no-pdf-4mmc). The DEV article notes that a 4x6 label at 203 dpi is 812 x 1218 dots, and that sending a 203 dpi layout to a 300 dpi printer shrinks it to two-thirds. The printer's dpi must be a stored setting.

Agent security rules (from the same sources): bind to 127.0.0.1 only if the agent is local, check the Origin against an allowlist, reject non-loopback Host headers, and serialise jobs per printer so two tabs cannot interleave two labels. For our pull agent: the agent authenticates with a per-agent credential stored as a hash, shown once (the `RailDevice` pattern), and each job carries an idempotency key so a retried poll never prints twice.

## 4. Scanners

- **Web app (Waybills, Batch Scan, the warehouse hub):** a keyboard-wedge scanner works without code. Zebra DataWedge keystroke output types the code into the focused field. Enable Enter as the terminator, keep the focus in the scan field, and set an inter-character delay of 20–50 ms if characters drop. Source: [Zebra TechDocs, Keystroke output](https://techdocs.zebra.com/datawedge/8-2/guide/output/keystroke/); [BarcodeAccuracy, MC9400 DataWedge guide](https://barcodeaccuracy.com/zebra-mc9400-datawedge-app-configuration-guide/).
- **Zebra Android driver devices:** the Capacitor DataWedge plugin receives scans as intents (Zebra Android only; iOS and web are not supported). Source: [Capgo, Zebra DataWedge plugin](https://capgo.app/docs/plugins/zebra-datawedge/getting-started/).
- **Phones without a Zebra scanner:** camera scanning in the driver app, with the same parser as the wedge.

Scanner output must go through one parser that validates the tracking-number format and rejects anything else before a state change. Keystroke input is typed text, so it must not be trusted as a command.

## 5. Phases

| Phase | Scope | Gate |
|---|---|---|
| L1 | Template settings per tenant and branch; ZPL II and TSPL generation from the same field layout; download as file | Layout tests at 203 and 300 dpi; a QR and Code128 decode test |
| L2 | Print agent (outbound pull, hashed credential, idempotent jobs, per-printer lock); print log | Security review; mutation test that an unpaired agent cannot pull |
| L3 | Scanner profile guide for keystroke wedge; Zebra DataWedge profile for driver devices | Field test on a Zebra device |

L1 needs schema for stored templates and branch defaults. L2 needs schema for agents, printers and print jobs. Both are schema changes, so each needs your go-ahead before work starts. L3 needs no schema.

## 6. Decisions I need from you

1. Which printer families must work first: Zebra only, or Zebra plus TSC and generic TSPL?
2. Who may print: warehouse and dispatch only, or drivers as well? (The rule already set: warehouse may not assign drivers; printing rights are separate.)
3. Go-ahead for the L2 schema (agents, printers, print jobs).
