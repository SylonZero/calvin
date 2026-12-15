#!/usr/bin/env bash
# Start the local seeded CodePlans instance (for testing the assistant against
# a throwaway workspace) on port 4123.
#
# The CodePlans source lives in codeplans-local/ (a separate clone, not part of
# this repo): git clone https://github.com/SylonZero/CodePlans.git codeplans-local
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
LOCAL="$ROOT/codeplans-local"
[ -d "$LOCAL" ] || LOCAL="$ROOT/codeplans-local"

if [ ! -d "$LOCAL" ]; then
  echo "codeplans-local/ not found."
  echo "Clone it first: git clone https://github.com/SylonZero/CodePlans.git codeplans-local"
  exit 1
fi

cd "$LOCAL"
if [ ! -d node_modules ]; then
  echo "Installing CodePlans dependencies…"
  pnpm install
fi
if [ ! -f .env.local ]; then
  cp .env.example .env.local
  sed -i '' 's/^PORT=3000/PORT=4123/' .env.local
fi
if [ ! -f data/codeplans.db ]; then
  echo "Seeding the local database…"
  pnpm db:migrate
  pnpm db:seed
  pnpm db:seed-demo
  if [ -f scripts/mint-local-keys.ts ]; then
    node --env-file=.env.local --import=tsx scripts/mint-local-keys.ts
  fi
fi

echo "Starting local CodePlans on http://localhost:4123 …"
PORT=4123 pnpm dev
