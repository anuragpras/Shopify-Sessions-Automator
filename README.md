<p align="center">
  <img src="https://raw.githubusercontent.com/anuragpras/Shopify-Sessions-Automator/main/download%20(2).svg" width="100%" alt="Shopify Sessions Automator Banner">
</p>

<img width="1672" height="941" alt="sessions-img" src="https://github.com/user-attachments/assets/5b2b0081-8553-4f93-91b4-717ff614a4fb" />

# Shopify Sessions → Google Sheets Sync (ShopifyQL Edition)



A high-performance Google Apps Script for automated synchronization of Shopify traffic and session data into Google Sheets. Built with **ShopifyQL**, this tool allows you to bypass the limitations of pre-built reports and extract granular attribution data for custom BI dashboards.

---

## ✨ Features

- **📊 Granular Traffic Data**: Captures sessions grouped by date, traffic type, channel, referrer domain, and all five UTM parameters (`source`, `medium`, `campaign`, `term`, `content`).
- **🤖 Bot Filtering**: Automatically filters out "Headless Chrome" and common automation traffic to keep your analytics clean.
- **🔗 Intelligent Attribution**: Automatically combines Shopify's `referring_medium` and `referrer_source` into a unified `combined_medium` field for easier reporting.
- **🔄 Bulletproof Syncing**:
    - **Chunked Backfill**: Pulls historical data in 7-day windows (configurable) to avoid API timeouts.
    - **Auto-Resume**: Saves a "cursor" in the background; if a run times out, the next one picks up exactly where it left off.
    - **Upsert Logic**: Compares new data against existing rows to update session counts for the same date/attribution mix instead of creating duplicates.
- **⏰ Set & Forget**: Includes a one-click setup for a daily 5 AM sync trigger.
- **🛡️ Error Handling**: Robust retries for HTTP 429 (Rate Limited) and GraphQL `THROTTLED` errors.

---

## 🛠️ Installation & Setup

### 1. Shopify API Requirements
1. Log in to your Shopify Admin.
2. Navigate to **Settings** > **Apps and sales channels** > **Develop apps**.
3. Create a new app and configure **Admin API scopes**.
4. **Important**: Enable `read_reports` (This is required for ShopifyQL session data).
5. Install the app and copy your **Admin API access token**.

### 2. Google Sheets Configuration
1. Open a new Google Spreadsheet.
2. Go to **Extensions** > **Apps Script**.
3. Replace the contents of `Code.gs` with the provided script.
4. Update the `CONFIG` block:
    ```javascript
    var CONFIG = {
      SHOP:           "your-shop-name",    // your .myshopify.com subdomain
      ACCESS_TOKEN:   "shpat_xxxxxx",      // Needs read_reports scope
      TIMEZONE:       "America/New_York",  // Your local timezone
      BACKFILL_START: "2023-01-01",        // Date to start pulling data
      // ... other defaults are usually fine
    };
    ```
5. Click **Save**.

### 3. Initialize the Automation
1. Refresh your spreadsheet to see the **Shopify Sessions** menu.
2. Click **Shopify Sessions** > **✖ Reset Backfill Memory**.
3. Click **Shopify Sessions** > **▶ Run Backfill**. 
    - *Note: If you have years of data, you may need to run this a few times until the alert says "Complete".*
4. Click **Shopify Sessions** > **⏰ Create Daily Trigger** to automate the sync.

---

## 📋 Column Reference

| Column | Description |
| :--- | :--- |
| **date** | The day the sessions occurred. |
| **sessions** | Total count of sessions for this specific attribution mix. |
| **traffic_type** | Categorization (e.g., direct, search, social). |
| **referring_channel** | The marketing channel identified by Shopify. |
| **combined_medium** | A cleaned, unified medium (Maps `referring_medium` or `referrer_source`). |
| **referrer_domain** | The domain the visitor came from (e.g., `google.com`). |
| **utm_source/med/etc** | The 5 standard marketing UTM parameters. |
| **last_updated** | Timestamp of when the row was last synced. |

---

## 🔧 Maintenance & Tips

- **Resuming a Sync**: If the backfill stops due to time limits, just click **Run Backfill** again. It will automatically start from the last saved date.
- **Cleaning Data**: If you want to change your mapping logic, simply edit the `_transform` function and run **Reset Backfill Memory** before re-running the sync.
- **Log Monitoring**: Keep an eye on the `Sessions_Log` sheet to see how many rows are being updated vs. inserted in each batch.

---

## 🤝 Contributing
Feel free to open an issue or PR if you'd like to add support for more ShopifyQL tables (like `sales` or `customers`).

## 📄 License
This project is licensed under the **MIT License**.
