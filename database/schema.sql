-- ============================================================================
-- RESQ BANGLADESH — MySQL / MariaDB Schema (XAMPP)
-- Database name: resq_bangladesh
-- How to use:
--   Option A (phpMyAdmin): http://localhost/phpmyadmin -> Import -> this file
--   Option B (XAMPP shell / VS Code terminal):
--     C:\xampp\mysql\bin\mysql.exe -u root < database\schema.sql
--   Option C (recommended, also seeds data):  npm run db:setup
-- The app (server/db.ts) also creates these tables automatically on first run.
-- ============================================================================

CREATE DATABASE IF NOT EXISTS resq_bangladesh
  CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
USE resq_bangladesh;

-- ---------------------------------------------------------------- users
CREATE TABLE IF NOT EXISTS users (
  id            VARCHAR(40)  NOT NULL PRIMARY KEY,
  name          VARCHAR(120) NOT NULL,
  email         VARCHAR(191) NOT NULL UNIQUE,
  role          VARCHAR(40)  NOT NULL DEFAULT 'citizen',
  password_hash TEXT         NOT NULL,
  account_status VARCHAR(20) NOT NULL DEFAULT 'ACTIVE',
  created_at    DATETIME     NULL,
  last_login_at DATETIME     NULL,
  sort_order    INT          NOT NULL DEFAULT 0,
  data          JSON         NOT NULL,
  INDEX idx_users_role (role),
  INDEX idx_users_status (account_status)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- ---------------------------------------------------------------- incidents
CREATE TABLE IF NOT EXISTS incidents (
  id                VARCHAR(40)  NOT NULL PRIMARY KEY,
  tracking_code     VARCHAR(20)  NULL,
  category          VARCHAR(60)  NOT NULL,
  title             VARCHAR(255) NOT NULL,
  description       TEXT         NULL,
  status            VARCHAR(30)  NOT NULL DEFAULT 'PENDING',
  mission_stage     VARCHAR(30)  NULL,
  severity          VARCHAR(20)  NULL,
  district          VARCHAR(100) NULL,
  upazila           VARCHAR(100) NULL,
  division          VARCHAR(100) NULL,
  lat               DECIMAL(10,6) NULL,
  lng               DECIMAL(10,6) NULL,
  affected_people   INT          NOT NULL DEFAULT 1,
  has_injured       TINYINT(1)   NOT NULL DEFAULT 0,
  has_trapped       TINYINT(1)   NOT NULL DEFAULT 0,
  reporter_name     VARCHAR(120) NULL,
  reporter_phone    VARCHAR(40)  NULL,
  assigned_team_id  VARCHAR(40)  NULL,
  is_demo           TINYINT(1)   NOT NULL DEFAULT 0,
  data_source       VARCHAR(20)  NOT NULL DEFAULT 'real',
  incident_at       DATETIME     NULL,
  sort_order        INT          NOT NULL DEFAULT 0,
  data              JSON         NOT NULL,
  INDEX idx_incidents_status (status),
  INDEX idx_incidents_category (category),
  INDEX idx_incidents_district (district),
  INDEX idx_incidents_tracking (tracking_code),
  INDEX idx_incidents_team (assigned_team_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- ------------------------------------------------- incident child tables
CREATE TABLE IF NOT EXISTS incident_updates (
  incident_id VARCHAR(40) NOT NULL,
  update_idx  INT         NOT NULL DEFAULT 0,
  updated_at  VARCHAR(40) NULL,
  message     TEXT        NULL,
  updated_by  VARCHAR(191) NULL,
  PRIMARY KEY (incident_id, update_idx),
  INDEX idx_updates_incident (incident_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS incident_media (
  id          VARCHAR(80)  NOT NULL PRIMARY KEY,
  incident_id VARCHAR(40)  NOT NULL,
  media_type  VARCHAR(20)  NULL,
  url         VARCHAR(500) NULL,
  mime_type   VARCHAR(100) NULL,
  caption     VARCHAR(255) NULL,
  sort_order  INT          NOT NULL DEFAULT 0,
  data        JSON         NOT NULL,
  INDEX idx_media_incident (incident_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS incident_audit_logs (
  incident_id VARCHAR(40)  NOT NULL,
  audit_id    VARCHAR(60)  NOT NULL,
  action      VARCHAR(80)  NULL,
  actor       VARCHAR(191) NULL,
  actor_role  VARCHAR(60)  NULL,
  new_status  VARCHAR(30)  NULL,
  details     TEXT         NULL,
  sort_order  INT          NOT NULL DEFAULT 0,
  data        JSON         NOT NULL,
  PRIMARY KEY (incident_id, audit_id),
  INDEX idx_audit_incident (incident_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- ---------------------------------------------------------------- rescue teams
CREATE TABLE IF NOT EXISTS rescue_teams (
  id            VARCHAR(40)  NOT NULL PRIMARY KEY,
  name          VARCHAR(191) NOT NULL,
  team_type     VARCHAR(80)  NULL,
  base_district VARCHAR(100) NULL,
  division      VARCHAR(100) NULL,
  contact_phone VARCHAR(40)  NULL,
  member_count  INT          NOT NULL DEFAULT 0,
  available     TINYINT(1)   NOT NULL DEFAULT 1,
  active_mission_id VARCHAR(60) NULL,
  lat           DECIMAL(10,6) NULL,
  lng           DECIMAL(10,6) NULL,
  sort_order    INT          NOT NULL DEFAULT 0,
  data          JSON         NOT NULL,
  INDEX idx_teams_district (base_district),
  INDEX idx_teams_available (available)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- ---------------------------------------------------------------- shelters
CREATE TABLE IF NOT EXISTS shelters (
  id               VARCHAR(40)  NOT NULL PRIMARY KEY,
  name             VARCHAR(191) NOT NULL,
  district         VARCHAR(100) NULL,
  upazila          VARCHAR(100) NULL,
  division         VARCHAR(100) NULL,
  capacity         INT          NOT NULL DEFAULT 0,
  current_occupancy INT         NOT NULL DEFAULT 0,
  contact_number   VARCHAR(40)  NULL,
  lat              DECIMAL(10,6) NULL,
  lng              DECIMAL(10,6) NULL,
  sort_order       INT          NOT NULL DEFAULT 0,
  data             JSON         NOT NULL,
  INDEX idx_shelters_district (district)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- ---------------------------------------------------------------- hospitals
CREATE TABLE IF NOT EXISTS hospitals (
  id                    VARCHAR(40)  NOT NULL PRIMARY KEY,
  name                  VARCHAR(191) NOT NULL,
  hospital_type         VARCHAR(100) NULL,
  district              VARCHAR(100) NULL,
  division              VARCHAR(100) NULL,
  total_beds            INT          NOT NULL DEFAULT 0,
  available_icu_beds    INT          NOT NULL DEFAULT 0,
  available_general_beds INT         NOT NULL DEFAULT 0,
  ambulance_available   INT          NOT NULL DEFAULT 0,
  contact_phone         VARCHAR(40)  NULL,
  lat                   DECIMAL(10,6) NULL,
  lng                   DECIMAL(10,6) NULL,
  sort_order            INT          NOT NULL DEFAULT 0,
  data                  JSON         NOT NULL,
  INDEX idx_hospitals_district (district)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- ---------------------------------------------------------------- alerts
CREATE TABLE IF NOT EXISTS alerts (
  id              VARCHAR(40)  NOT NULL PRIMARY KEY,
  title_en        VARCHAR(255) NULL,
  alert_type      VARCHAR(100) NULL,
  warning_level   VARCHAR(100) NULL,
  issued_at       VARCHAR(40)  NULL,
  expires_at      VARCHAR(40)  NULL,
  is_broadcasting TINYINT(1)   NOT NULL DEFAULT 0,
  sort_order      INT          NOT NULL DEFAULT 0,
  data            JSON         NOT NULL,
  INDEX idx_alerts_broadcasting (is_broadcasting)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- ---------------------------------------------------------------- safe people
CREATE TABLE IF NOT EXISTS safe_people (
  id           VARCHAR(60)  NOT NULL PRIMARY KEY,
  name         VARCHAR(120) NOT NULL,
  phone        VARCHAR(40)  NULL,
  location     VARCHAR(255) NULL,
  notes        TEXT         NULL,
  recorded_at  VARCHAR(40)  NULL,
  sort_order   INT          NOT NULL DEFAULT 0,
  data         JSON         NOT NULL,
  INDEX idx_safe_phone (phone)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- ---------------------------------------------------------------- notifications
CREATE TABLE IF NOT EXISTS notifications (
  id          VARCHAR(60)  NOT NULL PRIMARY KEY,
  title       VARCHAR(255) NULL,
  message     TEXT         NULL,
  notif_type  VARCHAR(30)  NULL,
  is_read     TINYINT(1)   NOT NULL DEFAULT 0,
  incident_id VARCHAR(40)  NULL,
  timestamp_str VARCHAR(60) NULL,
  sort_order  INT          NOT NULL DEFAULT 0,
  data        JSON         NOT NULL,
  INDEX idx_notif_incident (incident_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- ---------------------------------------------------------------- delivery logs
CREATE TABLE IF NOT EXISTS delivery_logs (
  id               VARCHAR(60)  NOT NULL PRIMARY KEY,
  incident_id      VARCHAR(40)  NULL,
  channel          VARCHAR(40)  NULL,
  status           VARCHAR(40)  NULL,
  recipient_summary VARCHAR(255) NULL,
  message          TEXT         NULL,
  timestamp_str    VARCHAR(40)  NULL,
  sort_order       INT          NOT NULL DEFAULT 0,
  data             JSON         NOT NULL,
  INDEX idx_delivery_incident (incident_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- ---------------------------------------------------------------- system audit logs
CREATE TABLE IF NOT EXISTS system_audit_logs (
  id          VARCHAR(60)  NOT NULL PRIMARY KEY,
  category    VARCHAR(40)  NULL,
  actor_id    VARCHAR(60)  NULL,
  actor_name  VARCHAR(191) NULL,
  active_role VARCHAR(40)  NULL,
  action      VARCHAR(100) NULL,
  target_id   VARCHAR(60)  NULL,
  details     TEXT         NULL,
  timestamp_str VARCHAR(40) NULL,
  sort_order  INT          NOT NULL DEFAULT 0,
  data        JSON         NOT NULL,
  INDEX idx_sysaudit_actor (actor_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
