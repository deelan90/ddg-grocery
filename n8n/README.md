# n8n shop reminder

`ddg-shop-reminder.json` is an importable n8n workflow. Once a day (6 pm Brisbane) it:

1. Reads `data.json` from this repo.
2. Predicts your next Coles shop (same rule as the app: typical gap between your last 8 shops).
3. If the shop is within 2 days, sends a phone push through [ntfy](https://ntfy.sh) saying the shop is coming up and which items look low.
4. Remembers it sent one, so you get one reminder per shop.

## Set up

1. In n8n choose **Import from file** and pick `ddg-shop-reminder.json`.
2. Open **Send phone push (ntfy)** and change `ddg-grocery-CHANGE-ME` to your own long random topic name.
3. Install the ntfy app on your phone and subscribe to that topic.
4. Open **Work out reminder**, set `FORCE_SEND = true`, run the workflow once to test, then set it back to `false`.
5. Switch the workflow to **Active**.

Optional: enable **Send email (optional)** after adding your Gmail login and address.

## Notes

- The reminder is only as fresh as `data.json`. If the data feed stops updating, the message says so.
- The low-item list is approximate. n8n can't see items you tick off in the app.
- "Remember it was sent" only saves while the workflow is Active, so a manual test run can send again.

# Receipt scanner and out-of-stock corrections

| File | What it does |
|---|---|
| `03-receipts-and-stock.sql` | Adds two tables and the functions both workflows call. It doesn't change your existing tables. |
| `ddg-receipt-scanner.json` | Reads receipt photos from the app with Gemini, then saves the checked receipt. |
| `ddg-stock-corrections.json` | Reads Coles' "Out-of-stock items in order #…" emails and corrects that order. |

## Set up

1. **Back up first:** `docker exec opdeeplex-postgres pg_dump -U grocery grocery > grocery-backup.sql`
2. **Add the functions:** `docker exec -i opdeeplex-postgres psql -U grocery -d grocery < 03-receipts-and-stock.sql`
3. **Import both workflows** into n8n, and select your existing logins in each step that needs one: Postgres, IMAP and Gemini.
   Both finish by calling your **DDG — Publish Dashboard** workflow.
4. **Publish both workflows.**
5. **In the app**, open **Settings** and set **n8n address** to your HTTPS Tailscale address. Your phone needs Tailscale on.

## How corrections work

- Coles' email lists **Ordered** and **Supplied** for each item. Supplied 0 removes the line, and a lower number reduces the quantity and cost.
- A **substitute** is added as its own line, at no more than the original item's price.
- The two Coles emails use different product numbers. The workflow reads the confirmation email too, to link them.
- If the correction arrives before the order is imported, it waits and retries every 6 hours.
- If an item can't be matched with confidence, nothing is changed. To list those: `SELECT * FROM stock_adjustments WHERE status = 'unmatched';`
- To undo one order: `SELECT undo_stock_adjustments('ORDER NUMBER');`

## Good to know

- The order total is adjusted from Coles' estimate. It isn't the final charged amount.
- With an n8n address set, receipt photos go to Google's Gemini. Without one, the phone reads them itself, which is less accurate.
- A receipt is skipped if a shop with the same date and total already exists.
- If you scan a Coles receipt and later import the same shop through the in-store file, it counts twice.
