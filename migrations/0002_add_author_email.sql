-- Migration for databases created before the author_email column existed.
-- Fresh databases get the column from schema.sql, so run this only once on
-- an existing database:
--   npx wrangler d1 execute blog-comments-db --local  --file=./migrations/0002_add_author_email.sql
--   npx wrangler d1 execute blog-comments-db --remote --file=./migrations/0002_add_author_email.sql
ALTER TABLE comments ADD COLUMN author_email TEXT;
