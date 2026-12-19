import { defineConfig } from 'drizzle-kit'

export default defineConfig({
  dialect: 'sqlite',
  schema: './libs/infrastructure/db/schema.mjs',
  out: './libs/infrastructure/db/migrations',
})
