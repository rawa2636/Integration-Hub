# Workspace

## Overview

pnpm workspace monorepo using TypeScript. Each package manages its own dependencies.

## Stack

- **Monorepo tool**: pnpm workspaces
- **Node.js version**: 24
- **Package manager**: pnpm
- **TypeScript version**: 5.9
- **API framework**: Express 5
- **Database**: PostgreSQL + Drizzle ORM
- **Validation**: Zod (`zod/v4`), `drizzle-zod`
- **API codegen**: Orval (from OpenAPI spec)
- **Build**: esbuild (CJS bundle)

## Architecture

### Integrated Systems
This project merges two systems:
1. **Trading Engine** (Platform-Extension): نظام تداول ذكي لـ XAU/USD يتصل بمنصة التحليل
2. **Model Harvester**: نظام اكتشاف وتقييم نماذج AI المجانية

### Data Flow
- **Intelligence Source**: `https://source-bootstrap--wenat95130.replit.app` (configured via `GOLD_SOURCE_URL`)
- يجلب بيانات السوق اللحظية كل 5 دقائق (DAILY mode) أو 3 دقائق (MID mode)
- يغذي محرك التداول بالإشارات والتحليل

### API Endpoints
- `GET /api/healthz` — Health check
- `GET /api/stats` — إحصائيات النماذج
- `GET /api/trader/account` — حساب المتداول
- `GET /api/trader/settings` — إعدادات التداول
- `PATCH /api/trader/settings` — تحديث الإعدادات
- `GET /api/trader/snapshot` — لقطة السوق الحالية من المصدر
- `GET /api/trader/dashboard` — لوحة تحكم كاملة
- `GET /api/trader/signals` — قائمة الإشارات
- `GET /api/trader/positions` — المراكز المفتوحة
- `POST /api/trader/cycle/run` — تشغيل دورة تداول يدوية
- `POST /api/harvest/run` — بدء جلسة اكتشاف النماذج
- `GET /api/harvest/status` — حالة الجلسة
- `GET /api/models` — قائمة النماذج المكتشفة
- `GET /api/runs` — سجل جلسات الاكتشاف

### Database Tables
- `trader_settings` — إعدادات المتداول
- `trader_account` — حساب وأرصدة
- `trader_snapshots` — لقطات السوق المحفوظة
- `trader_signals` — الإشارات المولدة
- `trader_positions` — المراكز المفتوحة والمغلقة
- `trader_equity_curve` — منحنى رأس المال
- `trader_cycle_state` — حالة الدورة التلقائية
- `models` — نماذج AI المكتشفة
- `model_history` — تاريخ أداء النماذج
- `harvest_runs` — سجل جلسات الحصاد

## Key Commands

- `pnpm run typecheck` — full typecheck across all packages
- `pnpm run build` — typecheck + build all packages
- `pnpm --filter @workspace/api-spec run codegen` — regenerate API hooks and Zod schemas from OpenAPI spec
- `pnpm --filter @workspace/db run push` — push DB schema changes (dev only)
- `pnpm --filter @workspace/api-server run dev` — run API server locally

See the `pnpm-workspace` skill for workspace structure, TypeScript setup, and package details.
