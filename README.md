# RESQ BANGLADESH — Smart Disaster & Emergency Response System
> **"Connecting People, Saving Lives During Emergencies."**

An intelligent, multi-agency disaster coordination MIS uniting citizens, registered volunteers, Fire Service & Civil Defence, hospitals, and district administrators across Bangladesh.

---
## 🏠 Homepage Preview

<p align="center">
  <img src="screenshots/Home Deshboard.png" alt="SafeBangla Homepage" width="100%">
</p>
[⬆ Back to Top](#-RESQ BANGLADESH — Smart Disaster & Emergency Response System)

## Academic Project Information

- **Institution:** BGC Trust University Bangladesh
- **Department:** Department of Computer Science & Engineering (CSE)
- **Course:** Software Development Project -1
- **Course Supervisor:** Ferdous Ara
- **Team Identifier:** Team-01
- **GitHub Repository:** [https://github.com/SayemSamir/ResQ-Bangladesh](https://github.com/SayemSamir/ResQ-Bangladesh)

---

## Team Members (Five Minds. One Mission.)

1. **Gazi Sayem Uddin Samir** — Undergraduate Student, Dept. of CSE
2. **Antunia Das** — Undergraduate Student, Dept. of CSE
3. **Ovin Paul** — Undergraduate Student, Dept. of CSE
4. **Montashir Nabil** — Undergraduate Student, Dept. of CSE
5. **Sadman Samir** — Undergraduate Student, Dept. of CSE

*(Team member details, technical skills, and assigned responsibilities are manageable via the built-in Admin Team Management portal).*

---

## Core System Architecture & Features

### 1. Citizen Emergency Portal (SOS Triage)
- **One-Tap SOS Dispatch:** Captures GPS coordinates, Division / District / Upazila, trapped & injured flags, casualty counts, and damage photos.
- **Bilingual NLP Classifier:** Detects disaster category (Flood, Cyclone, Fire, Earthquake, Landslide, Road Accident) in both English and Bengali.
- **Automated Severity Scoring:** Scores incident urgency from 1 to 10 based on trapped victims and life hazards.

### 2. Geospatial Intelligence & Deduplication
- **Haversine Distance Clustering:** Automatically detects potential duplicate panic reports within `< 1.5 km` radius to prevent emergency dispatch overload.
- **Shelter & Hospital Finder:** Spherical distance sorting locates the nearest cyclone shelters and district hospitals with live ICU bed capacity.

### 3. Rescue Operations & Mission Dispatch
- **6-Stage Mission Lifecycle:** `PENDING` &rarr; `VERIFIED` &rarr; `ASSIGNED` &rarr; `ACCEPTED` &rarr; `IN_PROGRESS` &rarr; `COMPLETED`.
- **Kanban Dispatch Board:** Real-time assignment to Bangladesh Fire Service, Red Crescent, Volunteer Brigades, and Medical Teams.

### 4. Relief & Resource Inventory
- District-level tracking of dry food packets, water purification tablets, life jackets, rescue boats, and emergency tents.

### 5. Academic Team & Project Profile Hub
- **Meet Our Team:** Responsive profile grid featuring all 5 members with neutral initial avatars, biographies, skills, and contribution breakdowns.
- **About the Project:** Problem statement, proposed solution, supervisor information, and architecture blueprint.
- **Project Journey:** 9-stage development timeline (Research, Requirements, UI/UX, Frontend, Backend, Database, AI/GIS, Testing, Deployment).
- **Engineering Docs:** Interactive viewer for PRD, SRS, System Architecture, Database ER Model, and Security Threat Model.
- **Admin Management:** In-app editing of member profiles, photo uploads, skill tags, contributions, and academic project metadata.

---

## Technology Stack

- **Frontend:** React 19, TypeScript, Vite, Tailwind CSS, Lucide Icons, Leaflet / OpenStreetMap
- **Backend:** Node.js + Express + TypeScript (`server.ts`, `tsx --watch`-style dev via `tsx server.ts`), REST API, server-side session tokens
- **Database:** MySQL / MariaDB via **XAMPP** — database name **`resq_bangladesh`**
  (schema in `database/schema.sql`, connection layer in `server/db.ts`).
  The app automatically falls back to `data/resq_db.json` if MySQL is stopped.
- **Testing:** Node.js native test runner (`node:test`, `node:assert`) via `tsx --test`

---

## Running Locally (VS Code + XAMPP)

### 1. Start XAMPP MySQL
1. Open **XAMPP Control Panel** and click **Start** next to **MySQL**.
2. (Optional) phpMyAdmin: <http://localhost/phpmyadmin> — database **`resq_bangladesh`** will appear after step 3.
   Apache is **not** required for this app (Express serves it on port 3000);
   only start Apache if you want to open phpMyAdmin through the browser.

### 2. Open the project in VS Code
```bash
code F:\resq-bangladesh   # or: File > Open Folder in VS Code
```
`.vscode/launch.json` already has debug configs:
**“RESQ: Full-stack server (localhost:3000)”** and **“RESQ: Setup XAMPP database”**.

### 3. Install & configure
```powershell
npm install
Copy-Item .env.example .env   # DB_USER=root, DB_PASSWORD= (empty), DB_NAME=resq_bangladesh
```

### 4. Create the database (one time)
```powershell
npm run db:setup
```
This creates database **`resq_bangladesh`**, all tables (`users`, `incidents`,
`incident_updates`, `incident_media`, `rescue_teams`, `shelters`, `hospitals`,
`alerts`, `safe_people`, `notifications`, `delivery_logs`, `system_audit_logs`)
and seeds the demo data. You can also import `database/schema.sql` in phpMyAdmin
(**Import** tab) instead — the app fills the rows on first run either way.

### 5. Run everything
```powershell
# Terminal 1 (VS Code terminal or Tasks: “RESQ: Run dev server”)
npm run dev
```
- Website: <http://localhost:3000>
- Health + database name: <http://localhost:3000/api/health>
- Table row counts: <http://localhost:3000/api/db/status>
- phpMyAdmin (database **`resq_bangladesh`**): <http://localhost/phpmyadmin>

### 6. Other commands
```powershell
npm test        # unit tests (geo, dispatch, security, store, auth...)
npm run lint    # tsc --noEmit type-check
npm run build   # production frontend build into dist/
npm start       # serve with tsx (NODE_ENV=production serves dist/)
```

> First run in the browser: use **First-Run Admin Setup** to claim the Super Admin
> account (stored in the `users` table), or set `RESQ_ADMIN_PASSCODE` in `.env`.
