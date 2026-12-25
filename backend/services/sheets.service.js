const { google } = require('googleapis');
const { normalizePrivateKey } = require('./googleKey');

// Build the service-account auth lazily. If Sheets credentials are absent the
// rest of the API (auth, inbox, OCR…) must still boot normally.
let auth = null;
function getAuth() {
  if (auth) return auth;

  const scopes = ['https://www.googleapis.com/auth/spreadsheets'];
  const keyFile = process.env.GOOGLE_APPLICATION_CREDENTIALS;
  const clientEmail = process.env.GOOGLE_CLIENT_EMAIL;
  const privateKey = process.env.GOOGLE_PRIVATE_KEY;

  if (clientEmail && privateKey) {
    auth = new google.auth.GoogleAuth({
      credentials: {
        project_id: process.env.GOOGLE_PROJECT_ID,
        client_email: clientEmail,
        private_key: privateKey.replace(/\\n/g, '\n'),
      },
      scopes,
    });
    return auth;
  }

  if (keyFile) {
    auth = new google.auth.GoogleAuth({ keyFile, scopes });
    return auth;
  }

  throw new Error('Google Sheets credentials are not configured');
}

async function getSheetsClient() {
  const client = await getAuth().getClient();
  return google.sheets({ version: 'v4', auth: client });
}

// ─────────────────────────────────────────────
// Create Spreadsheet For New Company
// ─────────────────────────────────────────────
exports.createCompanySheet = async (companyName) => {
  const sheets = await getSheetsClient();

  const response = await sheets.spreadsheets.create({
    resource: {
      properties: {
        title: `${companyName} - MSME360`
      },
      sheets: [
        { properties: { title: "Inventory" } },
        { properties: { title: "Customers" } },
        { properties: { title: "Vendors" } },
        { properties: { title: "Orders" } }
      ]
    }
  });

  return response.data.spreadsheetId;
};

// ─────────────────────────────────────────────
// Add Order
// ─────────────────────────────────────────────
exports.addOrder = async (spreadsheetId, orderData) => {
  const sheets = await getSheetsClient();

  await sheets.spreadsheets.values.append({
    spreadsheetId,
    range: "Orders!A1",
    valueInputOption: "RAW",
    resource: {     
      values: [[
        orderData.orderId,
        orderData.productId,
        orderData.productName,
        orderData.customerId,
        orderData.Quantity,
        orderData.Amount,
        orderData.Source,
        new Date().toISOString(),
        orderData.Status
      ]]
    }
  });
};

exports.addInventory = async (spreadsheetId, data) => {
  const sheets = await getSheetsClient();

  await sheets.spreadsheets.values.append({
    spreadsheetId,
    range: "Inventory!A1",
    valueInputOption: "RAW",
    resource: {
      values: [[
        data.productId,
        data.productName,
        data.price,
        data.stock,
        data.vendorId,
        new Date().toISOString()
      ]]
    }
  });
};

exports.addVendor = async (spreadsheetId, data) => {
  const sheets = await getSheetsClient();

  await sheets.spreadsheets.values.append({
    spreadsheetId,
    range: "Vendors!A1",
    valueInputOption: "RAW",
    resource: {
      values: [[
        data.vendorId,
        data.vendorName,
        data.phone,
        data.avgDeliveryDays,
        data.lateCount,
        data.priceRating,
        data.reliabilityScore,
        new Date().toISOString()
      ]]
    }
  });
};

exports.addCustomer = async (spreadsheetId, data) => {
  const sheets = await getSheetsClient();

  await sheets.spreadsheets.values.append({
    spreadsheetId,
    range: "Customers!A1",
    valueInputOption: "RAW",
    resource: {
      values: [[
        data.customerId,
        data.customerName,
        data.address,
        data.phone,
        data.preferredChannel,
        new Date().toISOString()
      ]]
    }
  });
};
const INVENTORY_HEADERS = ['SKU','Product Name','Aliases','Brand','Model','Variant','Unit','Stock On Hand','Reserved Stock','Reorder Point','Unit Price','Vendor ID'];
exports.validateSpreadsheetAccess = async (spreadsheetId) => {
  const sheets = await getSheetsClient();
  const response = await sheets.spreadsheets.get({ spreadsheetId, fields: 'spreadsheetId,properties.title,sheets.properties.title' });
  let tabs = (response.data.sheets || []).map((sheet) => sheet.properties?.title).filter(Boolean);
  if (!tabs.includes('Inventory')) {
    await sheets.spreadsheets.batchUpdate({
      spreadsheetId,
      resource: { requests: [{ addSheet: { properties: { title: 'Inventory' } } }] },
    });
    tabs = [...tabs, 'Inventory'];
  }
  return { spreadsheetId: response.data.spreadsheetId, title: response.data.properties?.title || 'Google Sheet', tabs };
};
exports.readInventory = async (spreadsheetId) => {
  const sheets = await getSheetsClient();
  const response = await sheets.spreadsheets.values.get({ spreadsheetId, range: 'Inventory!A1:L' });
  const rows = response.data.values || [];
  if (!rows.length) return [];
  const headers = rows[0].map((v) => String(v || '').trim().toLowerCase());
  return rows.slice(1).filter((row) => row.some((v) => String(v || '').trim())).map((row) => {
    const record = {};
    headers.forEach((header, index) => { record[header] = row[index] ?? ''; });
    return record;
  });
};
exports.replaceInventory = async (spreadsheetId, inventory) => {
  const sheets = await getSheetsClient();
  const values = [INVENTORY_HEADERS, ...(inventory || []).map((item) => [
    item.sku || '', item.name || '', Array.isArray(item.aliases) ? item.aliases.join('|') : '',
    item.brand || '', item.model || '', item.variant || '', item.unit || 'pcs',
    Number(item.availableStock ?? item.stockLevel ?? 0), Number(item.reservedStock || 0),
    item.reorderLevel ?? '', Number(item.price || 0), item.vendorId ? String(item.vendorId) : '',
  ])];
  await sheets.spreadsheets.values.clear({ spreadsheetId, range: 'Inventory!A:L' });
  await sheets.spreadsheets.values.update({ spreadsheetId, range: 'Inventory!A1', valueInputOption: 'RAW', resource: { values } });
  return { rowsWritten: Math.max(0, values.length - 1) };
};
