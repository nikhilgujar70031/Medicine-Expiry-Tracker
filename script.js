const getApiOverride = () => {
    const match = window.location.search.match(/[?&]api=([^&]+)/);
    if (!match) return "";

    try {
        return decodeURIComponent(match[1]).trim().replace(/\/+$/, "");
    } catch (error) {
        return match[1].trim().replace(/\/+$/, "");
    }
};

const API_BASE_URL = (() => {
    const configuredBase = (getApiOverride() || window.MEDICINE_API_BASE_URL || "").trim().replace(/\/+$/, "");

    if (configuredBase) {
        return `${configuredBase}/api`;
    }

    if (window.location.hostname === "localhost" || window.location.hostname === "127.0.0.1") {
        return "http://localhost:3000/api";
    }

    return "";
})();
const $ = (selector) => document.querySelector(selector);
const medicineList = $("#medicineList");
const LOW_STOCK_THRESHOLD = 5;
let medicines = [];
let activeFilter = "All";
let authToken = localStorage.getItem("medicineTrackerToken") || "";
let currentRole = localStorage.getItem("medicineTrackerRole") || "pharmacist";
let editingMedicineId = "";
let inventoryHistory = [];
let calendarDate = new Date();

function normalizeUsername(value) {
    const trimmed = String(value || "").trim();
    if (!trimmed) return "";
    const lower = trimmed.toLowerCase();
    return lower.endsWith("@gmail.com") ? lower : `${lower}@gmail.com`;
}

function getUsersStore() {
    try {
        return JSON.parse(localStorage.getItem("medicineTrackerUsers") || "{}") || {};
    } catch (error) {
        return {};
    }
}

function saveUsersStore(users) {
    localStorage.setItem("medicineTrackerUsers", JSON.stringify(users));
}

function getMedicinesStore() {
    try {
        return JSON.parse(localStorage.getItem("medicineTrackerMedicines") || "{}") || {};
    } catch (error) {
        return {};
    }
}

function saveMedicinesStore(store) {
    localStorage.setItem("medicineTrackerMedicines", JSON.stringify(store));
}

function getCurrentUsername() {
    return localStorage.getItem("medicineTrackerUser") || "";
}

function handleLocalApiRequest(path, options = {}) {
    const method = (options.method || "GET").toUpperCase();
    const body = options.body ? JSON.parse(options.body) : null;

    if (path === "/signup") {
        const username = normalizeUsername(body?.username);
        const password = String(body?.password || "");

        if (!username || !password) {
            throw new Error("Username and password are required.");
        }

        const users = getUsersStore();
        if (users[username]) {
            throw new Error("User already exists.");
        }

        const role = String(body?.role || "public");
        if (!new Set(["pharmacist", "public"]).has(role)) throw new Error("Choose Pharmacist or General Public.");
        if (password.length < 8) throw new Error("Use a password with at least 8 characters.");
        users[username] = { username, password, role };
        saveUsersStore(users);
        return { user: { username, role }, message: "Account created successfully." };
    }

    if (path === "/login") {
        const username = normalizeUsername(body?.username);
        const password = String(body?.password || "");
        const role = String(body?.role || "");

        if (!username || !password) {
            throw new Error("Username and password are required.");
        }

        const users = getUsersStore();
        const userRecord = users[username];
        if (!userRecord || userRecord.password !== password) {
            throw new Error("Incorrect username or password.");
        }
        const savedRole = userRecord.role || "pharmacist";
        if (savedRole !== role) throw new Error(`This account is registered as ${savedRole} and cannot use this login.`);

        const token = `local-${Math.random().toString(36).slice(2)}-${Date.now()}`;
        localStorage.setItem("medicineTrackerUser", username);
        localStorage.setItem("medicineTrackerToken", token);
        localStorage.setItem("medicineTrackerRole", savedRole);
        return { token, user: { username, role: savedRole } };
    }

    if (path === "/medicines") {
        const username = getCurrentUsername();

        if (!username) {
            throw new Error("Missing token");
        }

        if (method === "GET") {
            const medicinesStore = getMedicinesStore();
            return (medicinesStore[username] || []).map((medicine) => ({
                ...medicine,
                id: String(medicine.id || `${medicine.name}-${medicine.batch}`)
            }));
        }

        if (method === "POST") {
            const medicine = {
                ...body,
                expiryType: body?.expiryType === "best_before" ? "best_before" : "expiry",
                id: body?.id || `med-${Date.now()}-${Math.random().toString(16).slice(2)}`,
                quantity: Number(body?.quantity || 0),
                pricePerStrip: currentRole === "pharmacist" ? Number(body?.pricePerStrip) : 0,
                expectedToExpireStrips: currentRole === "pharmacist" ? Number(body?.expectedToExpireStrips) : 0,
                notes: String(body?.notes || "")
            };

            const minimumQuantity = currentRole === "pharmacist" ? 0 : 1;
            if (!medicine.name || !medicine.expiryDate || medicine.quantity < minimumQuantity || !Number.isInteger(medicine.quantity)) {
                throw new Error(currentRole === "pharmacist"
                    ? "Enter a medicine name, valid expiry date, and non-negative whole-number strip quantity."
                    : "Enter a medicine name, valid expiry date, and whole-number quantity greater than zero.");
            }
            if ((currentRole === "pharmacist" && (!medicine.batch || !medicine.manufacturingDate)) ||
                (medicine.expiryType === "best_before" && !medicine.manufacturingDate) ||
                (medicine.manufacturingDate && medicine.manufacturingDate > medicine.expiryDate)) {
                throw new Error("Enter a batch number and valid dates; manufacturing must be on or before expiry.");
            }
            if (currentRole === "pharmacist" && (!Number.isFinite(medicine.pricePerStrip) || medicine.pricePerStrip < 0 || !Number.isInteger(medicine.expectedToExpireStrips) || medicine.expectedToExpireStrips < 0 || medicine.expectedToExpireStrips > medicine.quantity)) {
                throw new Error("Price must be zero or more, and expected-to-expire strips must be between zero and the stock quantity.");
            }

            const store = getMedicinesStore();
            const currentList = store[username] || [];
            const existingIndex = currentList.findIndex((item) => item.id === medicine.id);
            if (currentRole === "pharmacist" && existingIndex < 0 && currentList.some((item) =>
                item.id !== medicine.id &&
                String(item.name || "").trim().toLowerCase() === medicine.name.trim().toLowerCase() &&
                String(item.batch || "").trim().toLowerCase() === medicine.batch.trim().toLowerCase()
            )) {
                throw new Error("This medicine batch already exists. Edit its existing record instead of adding it again.");
            }
            if (existingIndex >= 0) {
                currentList[existingIndex] = medicine;
            } else {
                currentList.push(medicine);
            }
            store[username] = currentList;
            saveMedicinesStore(store);
            return medicine;
        }
    }

    if (path.startsWith("/medicines/")) {
        const username = getCurrentUsername();
        if (!username) {
            throw new Error("Missing token");
        }

        const medicineId = path.split("/medicines/", 2)[1];
        const store = getMedicinesStore();
        const items = store[username] || [];
        store[username] = items.filter((medicine) => String(medicine.id) !== String(medicineId));
        saveMedicinesStore(store);
        return { message: "Medicine deleted successfully." };
    }

    if (path === "/history") {
        const username = getCurrentUsername();
        const store = JSON.parse(localStorage.getItem("medicineTrackerHistory") || "{}");
        return store[username] || [];
    }

    throw new Error("Request failed.");
}

async function apiRequest(path, options = {}) {
    if (!API_BASE_URL) {
        return handleLocalApiRequest(path, options);
    }

    const response = await fetch(`${API_BASE_URL}${path}`, {
        headers: {
            "Content-Type": "application/json",
            ...(authToken ? { Authorization: `Bearer ${authToken}` } : {}),
            ...(options.headers || {})
        },
        ...options
    });

    const contentType = response.headers.get("content-type") || "";
    const data = contentType.includes("application/json") ? await response.json() : await response.text();

    if (!response.ok) {
        const message = typeof data === "string" ? data : (data.message || "Request failed.");
        throw new Error(message);
    }

    return data;
}

function updateExpiryDate() {
    if ($("input[name='expiryType']:checked").value !== "best_before") return;

    const manufacturingDate = $("#manufacturingDate").value;
    const shelfLifeDuration = Number($("#shelfLifeDuration").value);
    if (!manufacturingDate || !Number.isInteger(shelfLifeDuration) || shelfLifeDuration < 1) {
        $("#expiryDate").value = "";
        return;
    }

    const [year, month, day] = manufacturingDate.split("-").map(Number);
    const monthsToAdd = shelfLifeDuration * ($("#shelfLifeUnit").value === "years" ? 12 : 1);
    const targetMonth = month - 1 + monthsToAdd;
    const targetYear = year + Math.floor(targetMonth / 12);
    const targetMonthIndex = targetMonth % 12;
    const lastDayOfTargetMonth = new Date(Date.UTC(targetYear, targetMonthIndex + 1, 0)).getUTCDate();
    const expiry = new Date(Date.UTC(targetYear, targetMonthIndex, Math.min(day, lastDayOfTargetMonth)));

    $("#expiryDate").value = [
        expiry.getUTCFullYear(),
        String(expiry.getUTCMonth() + 1).padStart(2, "0"),
        String(expiry.getUTCDate()).padStart(2, "0")
    ].join("-");
}

function getDaysLeft(medicine) {
    const today = new Date();
    const expiry = new Date(`${medicine.expiryDate}T00:00:00`);
    today.setHours(0, 0, 0, 0);
    return Math.ceil((expiry - today) / 86400000);
}

function getStatus(daysLeft) {
    if (daysLeft < 0) return "Expired";
    if (daysLeft <= 30) return "Expiring Soon";
    return "Safe";
}

function isLowStock(medicine) {
    return Number(medicine.quantity) <= LOW_STOCK_THRESHOLD;
}

function getExpiryTypeLabel(expiryType) {
    return expiryType === "best_before" ? "Best before" : "Exact expiry date";
}

function getUniqueBatchRecords(records = medicines) {
    const seen = new Set();
    return records.filter((medicine) => {
        const key = `${String(medicine.name || "").trim().toLowerCase()}\u0000${String(medicine.batch || "").trim().toLowerCase()}`;
        if (!medicine.batch || seen.has(key)) return false;
        seen.add(key);
        return true;
    });
}

function getPricePerStrip(medicine) {
    const price = Number(medicine.pricePerStrip);
    return Number.isFinite(price) && price >= 0 ? price : 0;
}

function getExpectedToExpireStrips(medicine) {
    const expected = Number(medicine.expectedToExpireStrips);
    const quantity = Number(medicine.quantity);
    return Number.isInteger(expected) && expected >= 0 && Number.isFinite(quantity)
        ? Math.min(expected, Math.max(0, quantity))
        : 0;
}

function formatCurrency(value) {
    return new Intl.NumberFormat("en-IN", { style: "currency", currency: "INR" }).format(value);
}

function updateMedicineValuePreview() {
    if (!$("#quantity")) return;
    const quantity = Number($("#quantity").value);
    const price = Number($("#pricePerStrip").value);
    const validQuantity = Number.isInteger(quantity) && quantity >= 0 ? quantity : 0;
    const validPrice = Number.isFinite(price) && price >= 0 ? price : 0;
    const existingMedicine = medicines.find((medicine) => String(medicine.id) === editingMedicineId);
    const expectedToExpire = Math.min(getExpectedToExpireStrips(existingMedicine || {}), validQuantity);
    $("#formStockValue").textContent = formatCurrency(validQuantity * validPrice);
    $("#formWasteValue").textContent = formatCurrency(expectedToExpire * validPrice);
}

function updateExpiryTypeLabel() {
    const expiryType = $("input[name='expiryType']:checked").value;
    const isBestBefore = expiryType === "best_before";
    const isPublic = currentRole === "public";
    $("#manufacturingDateField").hidden = isPublic && !isBestBefore;
    $("#manufacturingDate").required = !isPublic || isBestBefore;
    $("#shelfLifeField").hidden = !isBestBefore;
    $("#shelfLifeDuration").required = isBestBefore;
    $("#expiryDateField").hidden = isBestBefore;
    $("#expiryDate").required = !isBestBefore;
    if (isBestBefore) {
        updateExpiryDate();
    }
}

function escapeHtml(value) {
    return String(value).replace(/[&<>\'\"]/g, (character) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "'": "&#039;", '"': "&quot;" }[character]));
}

function renderCalendar() {
    const year = calendarDate.getFullYear();
    const month = calendarDate.getMonth();
    const firstWeekday = new Date(year, month, 1).getDay();
    const daysInMonth = new Date(year, month + 1, 0).getDate();
    const cells = Array.from({ length: firstWeekday }, () => `<div class="calendar-day blank" aria-hidden="true"></div>`);
    $("#calendarMonth").textContent = calendarDate.toLocaleDateString(undefined, { month: "long", year: "numeric" });

    for (let day = 1; day <= daysInMonth; day += 1) {
        const dateValue = `${year}-${String(month + 1).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
        const due = medicines.filter((medicine) => medicine.expiryDate === dateValue);
        cells.push(`<div class="calendar-day"><span>${day}</span>${due.map((medicine) => `<small class="calendar-event ${getStatus(getDaysLeft(medicine)).toLowerCase().replace(" ", "-")}" title="${escapeHtml(medicine.name)}">${escapeHtml(medicine.name)}</small>`).join("")}</div>`);
    }

    $("#expiryCalendar").innerHTML = `<div class="calendar-weekdays">${["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].map((day) => `<span>${day}</span>`).join("")}</div><div class="calendar-days">${cells.join("")}</div>`;
}

async function loadHistory() {
    try {
        inventoryHistory = await apiRequest("/history");
    } catch (error) {
        inventoryHistory = [];
    }
    const historyList = $("#historyList");
    historyList.innerHTML = inventoryHistory.length
        ? inventoryHistory.map((entry) => `<div class="history-row"><span class="history-dot"></span><div><strong>${escapeHtml(entry.action)} · ${escapeHtml(entry.medicineName)}</strong><small>${escapeHtml(entry.changedAt || "Saved in this browser")}</small></div></div>`).join("")
        : `<div class="empty-state compact"><h3>No activity yet</h3><p>Added, edited, and deleted records will appear here.</p></div>`;
}

function renderStockReport() {
    const rows = [
        ["Total medicines", medicines.length],
        ["Total stock units", medicines.reduce((sum, medicine) => sum + Number(medicine.quantity || 0), 0)],
        ["Safe", medicines.filter((medicine) => getStatus(getDaysLeft(medicine)) === "Safe").length],
        ["Expiring within 30 days", medicines.filter((medicine) => getStatus(getDaysLeft(medicine)) === "Expiring Soon").length],
        ["Units at expiry risk", medicines.filter((medicine) => getStatus(getDaysLeft(medicine)) === "Expiring Soon").reduce((sum, medicine) => sum + Number(medicine.quantity || 0), 0)],
        ["Expired", medicines.filter((medicine) => getStatus(getDaysLeft(medicine)) === "Expired").length]
    ];
    $("#stockReport").innerHTML = rows.map(([label, value]) => `<div class="report-row"><span>${escapeHtml(label)}</span><strong>${escapeHtml(value)}</strong></div>`).join("");
}

function renderWasteReport() {
    const records = getUniqueBatchRecords();
    const from = $("#reportExpiryFrom").value;
    const to = $("#reportExpiryTo").value;
    const report = $("#wasteReport");
    if (from && to && from > to) {
        $("#filteredStockValue").textContent = formatCurrency(0);
        $("#filteredWasteValue").textContent = formatCurrency(0);
        report.innerHTML = `<p class="report-filter-error" role="alert">The start date must be on or before the end date.</p>`;
        return;
    }

    const filtered = records.filter((medicine) =>
        (!from || medicine.expiryDate >= from) && (!to || medicine.expiryDate <= to)
    );
    const stockValue = filtered.reduce((sum, medicine) => sum + Number(medicine.quantity || 0) * getPricePerStrip(medicine), 0);
    const wasteValue = filtered.reduce((sum, medicine) => sum + getExpectedToExpireStrips(medicine) * getPricePerStrip(medicine), 0);
    $("#filteredStockValue").textContent = formatCurrency(stockValue);
    $("#filteredWasteValue").textContent = formatCurrency(wasteValue);
    report.innerHTML = filtered.length
        ? `<div class="waste-report-table"><div class="waste-report-row waste-report-header"><span>Medicine name</span><span>Batch number</span><span>Expiry date</span><span>Strips in stock</span><span>Price per strip</span><span>Expected to expire</span><span>Estimated waste value</span></div>${filtered.map((medicine) => `<div class="waste-report-row"><span>${escapeHtml(medicine.name || "")}</span><span>${escapeHtml(medicine.batch || "")}</span><span>${escapeHtml(medicine.expiryDate || "")}</span><span>${Number(medicine.quantity || 0)}</span><span>${formatCurrency(getPricePerStrip(medicine))}</span><span>${getExpectedToExpireStrips(medicine)}</span><span>${formatCurrency(getExpectedToExpireStrips(medicine) * getPricePerStrip(medicine))}</span></div>`).join("")}</div>`
        : `<div class="empty-state compact"><h3>No batches in this date range</h3><p>Change the expiry date filter to see batch estimates.</p></div>`;
}

function displayMedicines() {
    const searchTerm = $("#searchInput").value.trim().toLowerCase();
    const filtered = medicines
        .map((medicine, index) => ({ medicine, index, daysLeft: getDaysLeft(medicine) }))
        .filter(({ medicine, daysLeft }) => {
            const status = getStatus(daysLeft);
            const matchesFilter = activeFilter === "Low Stock"
                ? isLowStock(medicine)
                : activeFilter === "All" || status === activeFilter;
            const matchesSearch = (medicine.name || "").toLowerCase().includes(searchTerm) || (medicine.batch || "").toLowerCase().includes(searchTerm) || (medicine.notes || "").toLowerCase().includes(searchTerm);
            return matchesFilter && matchesSearch;
        });

    $("#totalCount").textContent = medicines.length;
    $("#stockCount").textContent = medicines.reduce((sum, medicine) => sum + Number(medicine.quantity || 0), 0);
    $("#safeCount").textContent = medicines.filter((medicine) => getStatus(getDaysLeft(medicine)) === "Safe").length;
    $("#soonCount").textContent = medicines.filter((medicine) => getStatus(getDaysLeft(medicine)) === "Expiring Soon").length;
    $("#expiredCount").textContent = medicines.filter((medicine) => getStatus(getDaysLeft(medicine)) === "Expired").length;
    const nearExpiry = medicines.filter((medicine) => getStatus(getDaysLeft(medicine)) === "Expiring Soon");
    $("#riskCount").textContent = `${nearExpiry.reduce((sum, medicine) => sum + Number(medicine.quantity || 0), 0)} units`;
    if (currentRole === "pharmacist") {
        const uniqueBatches = getUniqueBatchRecords();
        $("#totalStockValue").textContent = formatCurrency(uniqueBatches.reduce((sum, medicine) => sum + Number(medicine.quantity || 0) * getPricePerStrip(medicine), 0));
        $("#potentialWasteValue").textContent = formatCurrency(uniqueBatches.reduce((sum, medicine) => sum + getExpectedToExpireStrips(medicine) * getPricePerStrip(medicine), 0));
        $("#approachingBatchCount").textContent = uniqueBatches.filter((medicine) => getStatus(getDaysLeft(medicine)) === "Expiring Soon").length;
        renderWasteReport();
    }

    const lowStockMedicines = medicines.filter(isLowStock);
    const lowStockAlert = $("#lowStockAlert");
    lowStockAlert.hidden = currentRole !== "pharmacist" || lowStockMedicines.length === 0;
    if (!lowStockAlert.hidden) {
        const medicineListText = lowStockMedicines
            .map((medicine) => `${escapeHtml(medicine.name)} (${escapeHtml(medicine.quantity)} units)`)
            .join(", ");
        $("#lowStockMessage").innerHTML = `${lowStockMedicines.length} ${lowStockMedicines.length === 1 ? "medicine is" : "medicines are"} at or below ${LOW_STOCK_THRESHOLD} units: ${medicineListText}`;
    }

    const upcoming = medicines
        .filter((medicine) => getDaysLeft(medicine) >= 0)
        .sort((first, second) => first.expiryDate.localeCompare(second.expiryDate))
        .slice(0, 5);
    $("#upcomingList").innerHTML = upcoming.length
        ? upcoming.map((medicine) => `<div class="upcoming-row"><strong>${escapeHtml(medicine.name)}</strong><span>${escapeHtml(medicine.expiryDate)}</span><b class="status ${getStatus(getDaysLeft(medicine)).toLowerCase().replace(" ", "-")}">${getStatus(getDaysLeft(medicine))}</b></div>`).join("")
        : `<div class="empty-state compact"><h3>No upcoming expiries</h3><p>Medicines with future dates will appear here.</p></div>`;
    renderCalendar();
    renderStockReport();

    if (!filtered.length) {
        medicineList.innerHTML = `<div class="empty-state"><span>~</span><h3>No medicines found</h3><p>Add a medicine or adjust your search and filters.</p></div>`;
        return;
    }

    medicineList.innerHTML = `<div class="medicine-table"><div class="table-row table-header"><span>Medicine</span><span>Batch number</span><span>Dates</span><span>Quantity</span><span>Status</span><span>Actions</span></div>${filtered.map(({ medicine, index, daysLeft }) => {
        const status = getStatus(daysLeft);
        const daysLabel = daysLeft < 0 ? `${Math.abs(daysLeft)} days overdue` : `${daysLeft} days left`;
        const statusClass = status.toLowerCase().replace(" ", "-");
        const lowStockLabel = isLowStock(medicine) ? `<small class="low-stock-label">Low stock</small>` : "";
        const personalDetails = currentRole === "public" ? escapeHtml(medicine.notes || "Personal medicine") : `${escapeHtml(getExpiryTypeLabel(medicine.expiryType))} · Made ${escapeHtml(medicine.manufacturingDate)}`;
        return `<div class="table-row"><div class="medicine-name"><span class="medicine-icon">+</span><strong>${escapeHtml(medicine.name)}</strong></div><span class="muted">${currentRole === "public" ? "Personal" : escapeHtml(medicine.batch)}</span><span class="date-stack"><b>${escapeHtml(medicine.expiryDate)}</b><small>${personalDetails}</small></span><span>${escapeHtml(medicine.quantity)} units</span><span><b class="status ${statusClass}">${status}</b>${currentRole === "pharmacist" ? lowStockLabel : ""}<small class="days-left">${daysLabel}</small></span><span class="row-actions"><button class="edit-button" data-edit-id="${escapeHtml(medicine.id || index)}" type="button">Edit</button><button class="delete-button" data-id="${escapeHtml(medicine.id || index)}" type="button">Delete</button></span></div>`;
    }).join("")}</div>`;
}

async function loadMedicines() {
    if (!authToken) {
        medicines = [];
        displayMedicines();
        return;
    }

    try {
        medicines = await apiRequest("/medicines");
        displayMedicines();
        await loadHistory();
    } catch (error) {
        $("#medicineFormMessage").textContent = error.message;
        logout();
    }
}

async function saveMedicine(event) {
    event.preventDefault();
    const expiryType = $("input[name='expiryType']:checked").value;
    if (expiryType === "best_before") updateExpiryDate();

    try {
        const quantity = Number($("#quantity").value);
        const payload = {
            name: $("#medicineName").value.trim(),
            batch: currentRole === "pharmacist" ? $("#batchNumber").value.trim() : "",
            manufacturingDate: currentRole === "pharmacist" || expiryType === "best_before" ? $("#manufacturingDate").value : "",
            expiryType,
            expiryDate: $("#expiryDate").value,
            quantity,
            notes: $("#medicineNotes").value.trim()
        };
        if (currentRole === "pharmacist") {
            payload.pricePerStrip = Number($("#pricePerStrip").value);
            const existingMedicine = medicines.find((medicine) => String(medicine.id) === editingMedicineId);
            payload.expectedToExpireStrips = Math.min(getExpectedToExpireStrips(existingMedicine || {}), payload.quantity);
        }
        if (editingMedicineId) payload.id = editingMedicineId;
        const minimumQuantity = currentRole === "pharmacist" ? 0 : 1;
        if (!payload.name || !payload.expiryDate || !Number.isInteger(payload.quantity) || payload.quantity < minimumQuantity) {
            throw new Error(currentRole === "pharmacist"
                ? "Enter a name, valid expiry date, and a non-negative whole-number strip quantity."
                : "Enter a name, valid expiry date, and whole-number quantity greater than zero.");
        }
        if ((currentRole === "pharmacist" && (!payload.batch || !payload.manufacturingDate)) ||
            (expiryType === "best_before" && !payload.manufacturingDate) ||
            (payload.manufacturingDate && payload.manufacturingDate > payload.expiryDate)) {
            throw new Error("Enter a batch number and valid dates; manufacturing must be on or before expiry.");
        }
        if (currentRole === "pharmacist" && (!Number.isFinite(payload.pricePerStrip) || payload.pricePerStrip < 0)) {
            throw new Error("Price per strip must be a valid non-negative amount.");
        }
        if (currentRole === "pharmacist" && (!Number.isInteger(payload.expectedToExpireStrips) || payload.expectedToExpireStrips < 0 || payload.expectedToExpireStrips > payload.quantity)) {
            throw new Error("Expected-to-expire strips must be a whole number between zero and the current stock quantity. Update this estimate when stock changes.");
        }

        await apiRequest("/medicines", { method: "POST", body: JSON.stringify(payload) });
        if (!API_BASE_URL) saveLocalHistory(editingMedicineId ? "updated" : "added", payload.name);
        event.target.reset();
        editingMedicineId = "";
        $("#medicineDialogTitle").textContent = currentRole === "public" ? "Add a personal medicine" : "Add a medicine";
        $("#addMedicine").textContent = "Save Medicine";
        updateExpiryTypeLabel();
        $("#medicineDialog").close();
        await loadMedicines();
    } catch (error) {
        $("#medicineFormMessage").textContent = error.message;
    }
}

function saveLocalHistory(action, medicineName) {
    const username = getCurrentUsername();
    const store = JSON.parse(localStorage.getItem("medicineTrackerHistory") || "{}");
    store[username] = [{ action, medicineName, changedAt: new Date().toLocaleString() }, ...(store[username] || [])].slice(0, 100);
    localStorage.setItem("medicineTrackerHistory", JSON.stringify(store));
}

async function deleteMedicine(medicineId) {
    try {
        const removed = medicines.find((medicine) => String(medicine.id) === String(medicineId));
        await apiRequest(`/medicines/${medicineId}`, { method: "DELETE" });
        if (!API_BASE_URL && removed) saveLocalHistory("deleted", removed.name);
        await loadMedicines();
    } catch (error) {
        $("#medicineFormMessage").textContent = error.message;
    }
}

function showDashboard() {
    $("#loginPage").classList.add("hidden");
    $("#dashboardPage").classList.remove("hidden");
    const savedUser = localStorage.getItem("medicineTrackerUser") || "there";
    currentRole = localStorage.getItem("medicineTrackerRole") || currentRole;
    const isPublic = currentRole === "public";
    $("#dashboardPage").classList.toggle("public-dashboard", isPublic);
    $("#profileName").textContent = savedUser;
    $("#profileInitial").textContent = savedUser.charAt(0).toUpperCase();
    document.querySelectorAll(".pharmacist-only, .pharmacist-field").forEach((element) => { element.hidden = isPublic; });
    document.querySelectorAll(".public-field").forEach((element) => { element.hidden = !isPublic; });
    $("#batchNumber").required = !isPublic;
    $("#pricePerStrip").required = !isPublic;
    $("#quantity").min = isPublic ? "1" : "0";
    $("#quantityLabel").textContent = isPublic ? "Quantity" : "Number of strips in stock";
    $("#welcomeTitle").textContent = isPublic ? "My Home Medicine Box" : "Your medicines, all in one place.";
    $("#dashboardTitle").textContent = isPublic ? "My Home Medicine Box" : "Good to see you.";
    $("#dashboardSubtitle").textContent = isPublic ? "A simple view of your personal medicine cabinet." : "Here’s what’s happening with your medicine inventory.";
    $("#welcomeKicker").textContent = isPublic ? "PERSONAL MEDICINE CABINET" : "INVENTORY, MADE SIMPLE";
    $("#welcomeDescription").textContent = isPublic ? "Keep personal medicines and upcoming expiry dates in view." : "Keep quantities up to date and expiry dates in check.";
    $("#openAddMedicine").textContent = isPublic ? "+ Add personal medicine" : "+ Add Medicine";
    $("#searchInput").placeholder = isPublic ? "Medicine name or notes" : "Name or batch number";
    $("#statusFilter option[value='Low Stock']").hidden = isPublic;
    activeFilter = "All";
    $("#statusFilter").value = "All";
    $("#searchInput").value = "";
    updateExpiryTypeLabel();
    setView("overview");
    loadMedicines();
}

function setView(viewName) {
    document.querySelectorAll(".dashboard-view").forEach((view) => view.classList.toggle("hidden", view.id !== `${viewName}View`));
    document.querySelectorAll(".nav-item[data-view]").forEach((button) => button.classList.toggle("active", button.dataset.view === viewName));
    const titles = {
        overview: ["YOUR OVERVIEW", currentRole === "public" ? "My Home Medicine Box" : "Good to see you."],
        medicines: ["MEDICINE RECORDS", currentRole === "public" ? "Personal medicines" : "Medicine inventory"],
        calendar: ["EXPIRY DATES", "Expiry calendar"],
        history: ["RECENT ACTIVITY", "Inventory history"],
        reports: ["STOCK SUMMARY", "Medicine stock report"]
    };
    const [eyebrow, title] = titles[viewName] || titles.overview;
    $("#dashboardEyebrow").textContent = eyebrow;
    $("#dashboardTitle").textContent = title;
}

function showLogin() {
    $("#createAccountCard").classList.add("hidden");
    $("#loginCard").classList.remove("hidden");
    $("#loginMessage").textContent = "";
}

function showCreateAccount() {
    $("#loginCard").classList.add("hidden");
    $("#createAccountCard").classList.remove("hidden");
    $("#createAccountMessage").textContent = "";
    updatePharmacistInviteField();
}

function updatePharmacistInviteField() {
    const isPharmacist = $("#createAccountRole").value === "pharmacist";
    $("#pharmacistInviteField").hidden = !isPharmacist;
    $("#pharmacistInviteCode").required = isPharmacist && Boolean(API_BASE_URL);
}

function logout() {
    if (authToken && API_BASE_URL) {
        apiRequest("/logout", { method: "POST" }).catch(() => {});
    }
    authToken = "";
    localStorage.removeItem("medicineTrackerToken");
    localStorage.removeItem("medicineTrackerUser");
    localStorage.removeItem("medicineTrackerRole");
    localStorage.removeItem("medicineTrackerRemembered");
    sessionStorage.removeItem("medicineTrackerSession");
    $("#dashboardPage").classList.add("hidden");
    $("#loginPage").classList.remove("hidden");
    showLogin();
}

$("#createAccountForm").addEventListener("submit", async (event) => {
    event.preventDefault();
    const username = $("#createAccountEmail").value.trim();
    const password = $("#createAccountPassword").value;
    const role = $("#createAccountRole").value;

    if (password !== $("#confirmAccountPassword").value) {
        $("#createAccountMessage").textContent = "Passwords do not match.";
        return;
    }

    try {
        await apiRequest("/signup", {
            method: "POST",
            body: JSON.stringify({ username, password, role, pharmacistCode: $("#pharmacistInviteCode").value })
        });
        event.target.reset();
        showLogin();
        $("#loginEmail").value = username;
        $("#loginRole").value = role;
        $("#loginMessage").textContent = "Account created. Log in to continue.";
    } catch (error) {
        $("#createAccountMessage").textContent = error.message;
    }
});

$("#loginForm").addEventListener("submit", async (event) => {
    event.preventDefault();
    const user = $("#loginEmail").value.trim();
    const password = $("#loginPassword").value;
    const role = $("#loginRole").value;

    try {
        const response = await apiRequest("/login", {
            method: "POST",
            body: JSON.stringify({ username: user, password, role })
        });

        authToken = response.token;
        localStorage.setItem("medicineTrackerToken", authToken);
        localStorage.setItem("medicineTrackerUser", response.user.username);
        localStorage.setItem("medicineTrackerRole", response.user.role);
        sessionStorage.setItem("medicineTrackerSession", "true");
        if ($("#rememberMe").checked) localStorage.setItem("medicineTrackerRemembered", "true");
        showDashboard();
    } catch (error) {
        $("#loginMessage").textContent = error.message;
    }
});

$("#showCreateAccountButton").addEventListener("click", showCreateAccount);
$("#loginRole").addEventListener("change", () => { $("#createAccountRole").value = $("#loginRole").value; });
$("#createAccountRole").addEventListener("change", updatePharmacistInviteField);

$("#togglePassword").addEventListener("click", () => {
    const password = $("#loginPassword");
    const isPassword = password.type === "password";
    password.type = isPassword ? "text" : "password";
    $("#togglePassword").textContent = isPassword ? "Hide" : "Show";
});

[["#toggleCreatePassword", "#createAccountPassword"], ["#toggleConfirmPassword", "#confirmAccountPassword"]].forEach(([buttonSelector, inputSelector]) => {
    $(buttonSelector).addEventListener("click", () => {
        const password = $(inputSelector);
        const isPassword = password.type === "password";
        password.type = isPassword ? "text" : "password";
        $(buttonSelector).textContent = isPassword ? "Hide" : "Show";
    });
});

$("#loginEmail").value = localStorage.getItem("medicineTrackerRemembered") ? localStorage.getItem("medicineTrackerUser") || "" : "";
function openMedicineDialog(medicine = null) {
    editingMedicineId = medicine ? String(medicine.id) : "";
    $("#medicineForm").reset();
    $("#medicineFormMessage").textContent = "";
    $("#medicineDialogTitle").textContent = medicine ? "Edit medicine" : (currentRole === "public" ? "Add a personal medicine" : "Add a medicine");
    $("#medicineDialogIntro").textContent = currentRole === "public" ? "Add a medicine from your home medicine box." : "Enter the details to keep your stock up to date.";
    $("#addMedicine").textContent = medicine ? "Save Changes" : "Save Medicine";
    if (medicine) {
        $("#medicineName").value = medicine.name || "";
        $("#batchNumber").value = medicine.batch || "";
        $("#manufacturingDate").value = medicine.manufacturingDate || "";
        $("#expiryDate").value = medicine.expiryDate || "";
        $("#quantity").value = medicine.quantity || "";
        $("#medicineNotes").value = medicine.notes || "";
        $("#pricePerStrip").value = medicine.pricePerStrip ?? 0;
        const type = medicine.expiryType === "best_before" ? "best_before" : "expiry";
        $(`input[name='expiryType'][value='${type}']`).checked = true;
        if (type === "best_before" && medicine.manufacturingDate && medicine.expiryDate) {
            const [manufacturingYear, manufacturingMonth] = medicine.manufacturingDate.split("-").map(Number);
            const [expiryYear, expiryMonth] = medicine.expiryDate.split("-").map(Number);
            const months = (expiryYear - manufacturingYear) * 12 + expiryMonth - manufacturingMonth;
            const wholeYears = months > 0 && months % 12 === 0;
            $("#shelfLifeUnit").value = wholeYears ? "years" : "months";
            $("#shelfLifeDuration").value = wholeYears ? months / 12 : Math.max(1, months);
        }
    } else {
        $("#quantity").value = currentRole === "pharmacist" ? "0" : "";
        $("#pricePerStrip").value = "0";
    }
    updateMedicineValuePreview();
    updateExpiryTypeLabel();
    $("#medicineDialog").showModal();
}

$("#openAddMedicine").addEventListener("click", () => openMedicineDialog());
$("#closeDialog").addEventListener("click", () => $("#medicineDialog").close());
$("#medicineDialog").addEventListener("click", (event) => { if (event.target === $("#medicineDialog")) $("#medicineDialog").close(); });
$("#manufacturingDate").addEventListener("input", updateExpiryDate);
$("#shelfLifeDuration").addEventListener("input", updateExpiryDate);
$("#shelfLifeUnit").addEventListener("change", updateExpiryDate);
$(".date-type-options").addEventListener("change", updateExpiryTypeLabel);
["#quantity", "#pricePerStrip"].forEach((selector) => {
    $(selector).addEventListener("input", () => {
        $("#medicineFormMessage").textContent = "";
        updateMedicineValuePreview();
    });
});
$("#medicineForm").addEventListener("submit", saveMedicine);
$("#reportExpiryFrom").addEventListener("input", renderWasteReport);
$("#reportExpiryTo").addEventListener("input", renderWasteReport);

updateExpiryTypeLabel();
updatePharmacistInviteField();

$("#medicineList").addEventListener("click", (event) => {
    const button = event.target.closest(".delete-button");
    if (button) {
        deleteMedicine(button.dataset.id);
        return;
    }
    const editButton = event.target.closest(".edit-button");
    if (editButton) {
        const medicine = medicines.find((item) => String(item.id) === editButton.dataset.editId);
        if (medicine) openMedicineDialog(medicine);
    }
});

$("#searchInput").addEventListener("input", displayMedicines);
$("#statusFilter").addEventListener("change", (event) => { activeFilter = event.target.value; displayMedicines(); });
document.querySelectorAll("[data-view]").forEach((button) => button.addEventListener("click", () => setView(button.dataset.view)));
$("#previousMonth").addEventListener("click", () => { calendarDate = new Date(calendarDate.getFullYear(), calendarDate.getMonth() - 1, 1); renderCalendar(); });
$("#nextMonth").addEventListener("click", () => { calendarDate = new Date(calendarDate.getFullYear(), calendarDate.getMonth() + 1, 1); renderCalendar(); });
$("#downloadReport").addEventListener("click", () => {
    const rows = [["Medicine", "Batch", "Manufacturing date", "Expiry date", "Quantity", "Status"]];
    medicines.forEach((medicine) => rows.push([medicine.name, medicine.batch, medicine.manufacturingDate, medicine.expiryDate, medicine.quantity, getStatus(getDaysLeft(medicine))]));
    const csv = rows.map((row) => row.map((value) => `"${String(value ?? "").replace(/"/g, '""')}"`).join(",")).join("\r\n");
    const link = document.createElement("a");
    link.href = URL.createObjectURL(new Blob([csv], { type: "text/csv" }));
    link.download = "medicine-stock-report.csv";
    link.click();
    URL.revokeObjectURL(link.href);
});
$("#logoutButton").addEventListener("click", () => { logout(); });
document.querySelectorAll(".nav-item[data-action='add']").forEach((button) => button.addEventListener("click", () => openMedicineDialog()));

if (authToken && sessionStorage.getItem("medicineTrackerSession") === "true") showDashboard();
else if (authToken) showDashboard();
else showLogin();
