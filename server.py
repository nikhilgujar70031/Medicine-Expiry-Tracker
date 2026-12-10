#!/usr/bin/env python3
import hashlib
import hmac
import json
import math
import os
import secrets
import sqlite3
from datetime import date
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlparse

BASE_DIR = Path(__file__).resolve().parent
DB_PATH = BASE_DIR / "medicine_tracker.db"
PORT = int(os.environ.get("PORT", "3000"))
PHARMACIST_SIGNUP_CODE = os.environ.get("PHARMACIST_SIGNUP_CODE", "")


def connect_db():
    conn = sqlite3.connect(DB_PATH)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys = ON")
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS users (
            username TEXT PRIMARY KEY,
            password TEXT NOT NULL,
            role TEXT NOT NULL DEFAULT 'pharmacist'
        )
        """
    )
    user_columns = {row["name"] for row in conn.execute("PRAGMA table_info(users)").fetchall()}
    if "role" not in user_columns:
        conn.execute("ALTER TABLE users ADD COLUMN role TEXT NOT NULL DEFAULT 'pharmacist'")
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS medicines (
            id TEXT PRIMARY KEY,
            username TEXT NOT NULL,
            name TEXT NOT NULL,
            batch TEXT NOT NULL,
            manufacturing_date TEXT NOT NULL,
            expiry_date TEXT NOT NULL,
            expiry_type TEXT NOT NULL DEFAULT 'expiry',
            quantity INTEGER NOT NULL,
            price_per_strip REAL NOT NULL DEFAULT 0,
            expected_to_expire_strips INTEGER NOT NULL DEFAULT 0,
            record_type TEXT NOT NULL DEFAULT 'pharmacist',
            notes TEXT NOT NULL DEFAULT '',
            FOREIGN KEY (username) REFERENCES users(username) ON DELETE CASCADE
        )
        """
    )
    medicine_columns = {row["name"] for row in conn.execute("PRAGMA table_info(medicines)").fetchall()}
    if "expiry_type" not in medicine_columns:
        conn.execute("ALTER TABLE medicines ADD COLUMN expiry_type TEXT NOT NULL DEFAULT 'expiry'")
    if "record_type" not in medicine_columns:
        conn.execute("ALTER TABLE medicines ADD COLUMN record_type TEXT NOT NULL DEFAULT 'pharmacist'")
    if "notes" not in medicine_columns:
        conn.execute("ALTER TABLE medicines ADD COLUMN notes TEXT NOT NULL DEFAULT ''")
    if "price_per_strip" not in medicine_columns:
        conn.execute("ALTER TABLE medicines ADD COLUMN price_per_strip REAL NOT NULL DEFAULT 0")
    if "expected_to_expire_strips" not in medicine_columns:
        conn.execute("ALTER TABLE medicines ADD COLUMN expected_to_expire_strips INTEGER NOT NULL DEFAULT 0")
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS sessions (
            token TEXT PRIMARY KEY,
            username TEXT NOT NULL,
            created_at INTEGER NOT NULL DEFAULT (strftime('%s','now'))
        )
        """
    )
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS medicine_history (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            username TEXT NOT NULL,
            record_type TEXT NOT NULL,
            action TEXT NOT NULL,
            medicine_name TEXT NOT NULL,
            changed_at TEXT NOT NULL DEFAULT (datetime('now'))
        )
        """
    )
    conn.commit()
    return conn


def normalize_username(username):
    value = str(username or "").strip()
    if not value:
        return ""
    lower = value.lower()
    return lower if lower.endswith("@gmail.com") else f"{lower}@gmail.com"


def hash_password(password):
    salt = os.urandom(16)
    derived = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt, 100000)
    return f"{salt.hex()}:{derived.hex()}"


def verify_password(password, stored_hash):
    if not stored_hash or ":" not in stored_hash:
        return False
    salt_hex, hash_hex = stored_hash.split(":", 1)
    salt = bytes.fromhex(salt_hex)
    derived = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt, 100000)
    return hmac.compare_digest(derived.hex(), hash_hex)


def create_session(username):
    token = secrets.token_urlsafe(32)
    conn = connect_db()
    conn.execute("INSERT INTO sessions (token, username) VALUES (?, ?)", (token, username))
    conn.commit()
    conn.close()
    return token


def get_user_from_token(token):
    if not token:
        return None
    conn = connect_db()
    row = conn.execute(
        "SELECT users.username, users.role FROM sessions JOIN users USING (username) WHERE sessions.token = ?",
        (token,),
    ).fetchone()
    conn.close()
    return dict(row) if row else None


def remove_session(token):
    if not token:
        return
    conn = connect_db()
    conn.execute("DELETE FROM sessions WHERE token = ?", (token,))
    conn.commit()
    conn.close()


def get_user_medicines(username, role):
    conn = connect_db()
    value_fields = ", price_per_strip AS pricePerStrip, expected_to_expire_strips AS expectedToExpireStrips" if role == "pharmacist" else ""
    rows = conn.execute(
        f"""
        SELECT id, name, batch, manufacturing_date AS manufacturingDate,
             expiry_date AS expiryDate, expiry_type AS expiryType, quantity, notes{value_fields}
        FROM medicines
         WHERE username = ? AND record_type = ?
        ORDER BY rowid
        """,
        (username, role),
    ).fetchall()
    conn.close()
    return [dict(row) for row in rows]


def ensure_existing_user(username):
    conn = connect_db()
    row = conn.execute("SELECT username FROM users WHERE username = ?", (username,)).fetchone()
    conn.close()
    return row is not None


class MedicineHandler(BaseHTTPRequestHandler):
    server_version = "MedicineTrackerPython/1.0"

    def do_OPTIONS(self):
        self.send_response(204)
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type, Authorization")
        self.end_headers()

    def log_message(self, format, *args):
        return

    def _read_json(self):
        length = int(self.headers.get("Content-Length") or 0)
        if length <= 0:
            return {}
        body = self.rfile.read(length)
        if not body:
            return {}
        try:
            return json.loads(body.decode("utf-8"))
        except json.JSONDecodeError:
            return None

    def _send_json(self, status, payload):
        body = json.dumps(payload).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type, Authorization")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _require_auth(self):
        auth_header = self.headers.get("Authorization", "")
        if not auth_header.startswith("Bearer "):
            self._send_json(401, {"message": "Missing token"})
            return None
        token = auth_header.split(" ", 1)[1].strip()
        user = get_user_from_token(token)
        if not user:
            self._send_json(401, {"message": "Invalid token"})
            return None
        return user

    def _handle_signup(self):
        payload = self._read_json()
        if payload is None:
            self._send_json(400, {"message": "Invalid JSON body."})
            return

        username = normalize_username(payload.get("username"))
        password = payload.get("password")
        role = str(payload.get("role") or "public").strip()
        if not username or not password:
            self._send_json(400, {"message": "Username and password are required."})
            return
        if role not in ("pharmacist", "public"):
            self._send_json(400, {"message": "Choose Pharmacist or General Public."})
            return
        if role == "pharmacist" and (
            not PHARMACIST_SIGNUP_CODE
            or not hmac.compare_digest(str(payload.get("pharmacistCode") or ""), PHARMACIST_SIGNUP_CODE)
        ):
            self._send_json(403, {"message": "Pharmacist registration requires a valid administrator invite code."})
            return
        if len(str(password)) < 8:
            self._send_json(400, {"message": "Use a password with at least 8 characters."})
            return

        conn = connect_db()
        exists = conn.execute("SELECT 1 FROM users WHERE username = ?", (username,)).fetchone()
        if exists:
            conn.close()
            self._send_json(409, {"message": "User already exists."})
            return

        conn.execute(
            "INSERT INTO users (username, password, role) VALUES (?, ?, ?)",
            (username, hash_password(password), role),
        )
        conn.commit()
        conn.close()

        self._send_json(201, {"user": {"username": username, "role": role}, "message": "Account created successfully."})

    def _handle_login(self):
        payload = self._read_json()
        if payload is None:
            self._send_json(400, {"message": "Invalid JSON body."})
            return

        username = normalize_username(payload.get("username"))
        password = payload.get("password")
        if not username or not password:
            self._send_json(400, {"message": "Username and password are required."})
            return

        conn = connect_db()
        row = conn.execute("SELECT username, password, role FROM users WHERE username = ?", (username,)).fetchone()
        conn.close()
        if not row or not verify_password(password, row["password"]):
            self._send_json(401, {"message": "Incorrect username or password."})
            return
        requested_role = str(payload.get("role") or "").strip()
        if requested_role != row["role"]:
            self._send_json(403, {"message": f"This account is registered as {row['role']} and cannot use this login."})
            return

        token = create_session(username)
        self._send_json(200, {"token": token, "user": {"username": username, "role": row["role"]}})

    def _handle_medicines_get(self, user):
        medicines = get_user_medicines(user["username"], user["role"])
        self._send_json(200, medicines)

    def _handle_medicines_post(self, user, medicine_id=None):
        payload = self._read_json()
        if payload is None:
            self._send_json(400, {"message": "Invalid JSON body."})
            return

        username = user["username"]
        role = user["role"]
        name = str(payload.get("name") or "").strip()
        batch = str(payload.get("batch") or "").strip()
        manufacturing_date = str(payload.get("manufacturingDate") or "").strip()
        expiry_date = str(payload.get("expiryDate") or "").strip()
        if not name or not expiry_date or (role == "pharmacist" and (not batch or not manufacturing_date)):
            self._send_json(400, {"message": "All medicine fields are required."})
            return

        expiry_type = str(payload.get("expiryType") or "expiry").strip()
        if expiry_type not in ("expiry", "best_before"):
            self._send_json(400, {"message": "Date type must be expiry or best_before."})
            return
        if expiry_type == "best_before" and not manufacturing_date:
            self._send_json(400, {"message": "Manufacturing date is required when using a best-before date."})
            return

        try:
            quantity = int(payload.get("quantity"))
            date.fromisoformat(expiry_date)
            if manufacturing_date:
                date.fromisoformat(manufacturing_date)
        except (TypeError, ValueError):
            self._send_json(400, {"message": "Enter valid dates and a whole-number quantity."})
            return
        if quantity < (0 if role == "pharmacist" else 1):
            self._send_json(400, {"message": "Quantity must be a non-negative whole number for pharmacists and greater than zero for personal records."})
            return
        if manufacturing_date and manufacturing_date > expiry_date:
            self._send_json(400, {"message": "Manufacturing date must be on or before the expiry date."})
            return

        price_per_strip = 0.0
        expected_to_expire_strips = 0
        if role == "pharmacist":
            try:
                price_per_strip = float(payload.get("pricePerStrip"))
                expected_value = float(payload.get("expectedToExpireStrips"))
                if not expected_value.is_integer():
                    raise ValueError
                expected_to_expire_strips = int(expected_value)
            except (TypeError, ValueError):
                self._send_json(400, {"message": "Price must be a valid amount and expected-to-expire strips must be a whole number."})
                return
            if not math.isfinite(price_per_strip) or price_per_strip < 0 or expected_to_expire_strips < 0:
                self._send_json(400, {"message": "Price and expected-to-expire strips cannot be negative."})
                return
            if expected_to_expire_strips > quantity:
                self._send_json(400, {"message": "Expected-to-expire strips cannot exceed the available strip quantity."})
                return

        medicine = {
            "id": medicine_id or payload.get("id") or secrets.token_urlsafe(8),
            "name": name,
            "batch": batch,
            "manufacturingDate": manufacturing_date,
            "expiryDate": expiry_date,
            "expiryType": expiry_type,
            "quantity": quantity,
            "notes": str(payload.get("notes") or "").strip(),
        }
        if role == "pharmacist":
            medicine["pricePerStrip"] = price_per_strip
            medicine["expectedToExpireStrips"] = expected_to_expire_strips

        conn = connect_db()
        existing = conn.execute(
            "SELECT id FROM medicines WHERE id = ? AND username = ? AND record_type = ?",
            (medicine["id"], username, role),
        ).fetchone()
        if medicine_id and not existing:
            conn.close()
            self._send_json(404, {"message": "Medicine not found."})
            return
        if role == "pharmacist" and not existing:
            duplicate = conn.execute(
                """SELECT id FROM medicines WHERE username = ? AND record_type = ?
                   AND lower(trim(name)) = lower(trim(?)) AND lower(trim(batch)) = lower(trim(?))
                   AND id != ? LIMIT 1""",
                (username, role, name, batch, medicine["id"]),
            ).fetchone()
            if duplicate:
                conn.close()
                self._send_json(409, {"message": "This medicine batch already exists. Edit its existing record instead of adding it again."})
                return
        if existing:
            conn.execute(
                """UPDATE medicines SET name = ?, batch = ?, manufacturing_date = ?, expiry_date = ?,
                   expiry_type = ?, quantity = ?, notes = ?, price_per_strip = ?, expected_to_expire_strips = ?
                   WHERE id = ? AND username = ? AND record_type = ?""",
                (name, batch, manufacturing_date, expiry_date, expiry_type, quantity, medicine["notes"], price_per_strip, expected_to_expire_strips, medicine["id"], username, role),
            )
            action = "updated"
        else:
            conn.execute(
                """INSERT INTO medicines
                   (id, username, name, batch, manufacturing_date, expiry_date, expiry_type, quantity, record_type, notes, price_per_strip, expected_to_expire_strips)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
                (medicine["id"], username, name, batch, manufacturing_date, expiry_date, expiry_type, quantity, role, medicine["notes"], price_per_strip, expected_to_expire_strips),
            )
            action = "added"
        conn.execute(
            "INSERT INTO medicine_history (username, record_type, action, medicine_name) VALUES (?, ?, ?, ?)",
            (username, role, action, name),
        )
        conn.commit()
        conn.close()
        self._send_json(200 if existing else 201, medicine)

    def _handle_medicines_delete(self, user, medicine_id):
        conn = connect_db()
        record = conn.execute(
            "SELECT name FROM medicines WHERE id = ? AND username = ? AND record_type = ?",
            (medicine_id, user["username"], user["role"]),
        ).fetchone()
        if record:
            conn.execute(
                "DELETE FROM medicines WHERE id = ? AND username = ? AND record_type = ?",
                (medicine_id, user["username"], user["role"]),
            )
            conn.execute(
                "INSERT INTO medicine_history (username, record_type, action, medicine_name) VALUES (?, ?, 'deleted', ?)",
                (user["username"], user["role"], record["name"]),
            )
        conn.commit()
        conn.close()
        self._send_json(200, {"message": "Medicine deleted successfully."})

    def do_GET(self):
        parsed = urlparse(self.path)
        if parsed.path == "/api/health":
            self._send_json(200, {"ok": True, "message": "Medicine tracker backend is running"})
            return

        if parsed.path == "/api/medicines":
            user = self._require_auth()
            if user is None:
                return
            self._handle_medicines_get(user)
            return

        if parsed.path == "/api/history":
            user = self._require_auth()
            if user is None:
                return
            conn = connect_db()
            rows = conn.execute(
                "SELECT action, medicine_name AS medicineName, changed_at AS changedAt FROM medicine_history WHERE username = ? AND record_type = ? ORDER BY id DESC LIMIT 100",
                (user["username"], user["role"]),
            ).fetchall()
            conn.close()
            self._send_json(200, [dict(row) for row in rows])
            return

        self._send_json(404, {"message": "Not found."})

    def do_POST(self):
        parsed = urlparse(self.path)
        if parsed.path == "/api/signup":
            self._handle_signup()
            return

        if parsed.path == "/api/login":
            self._handle_login()
            return

        if parsed.path == "/api/logout":
            user = self._require_auth()
            if user is None:
                return
            token = self.headers.get("Authorization", "").split(" ", 1)[1].strip()
            remove_session(token)
            self._send_json(200, {"message": "Logged out successfully."})
            return

        if parsed.path == "/api/medicines":
            user = self._require_auth()
            if user is None:
                return
            self._handle_medicines_post(user)
            return

        self._send_json(404, {"message": "Not found."})

    def do_DELETE(self):
        parsed = urlparse(self.path)
        if parsed.path.startswith("/api/medicines/"):
            user = self._require_auth()
            if user is None:
                return
            medicine_id = parsed.path.split("/api/medicines/", 1)[1]
            self._handle_medicines_delete(user, medicine_id)
            return

        self._send_json(404, {"message": "Not found."})

    def do_PUT(self):
        parsed = urlparse(self.path)
        if parsed.path.startswith("/api/medicines/"):
            user = self._require_auth()
            if user is None:
                return
            medicine_id = parsed.path.split("/api/medicines/", 1)[1]
            self._handle_medicines_post(user, medicine_id)
            return
        self._send_json(404, {"message": "Not found."})


if __name__ == "__main__":
    connect_db()
    httpd = ThreadingHTTPServer(("0.0.0.0", PORT), MedicineHandler)
    print(f"Server running on http://localhost:{PORT}")
    httpd.serve_forever()
