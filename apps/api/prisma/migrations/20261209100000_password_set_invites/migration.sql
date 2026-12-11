-- Imported residents get a random password hash and cannot sign in until they set one from an invite.
ALTER TABLE "User" ADD COLUMN "passwordUnset" BOOLEAN NOT NULL DEFAULT false;

-- Global, like "Session": it holds a user id and a SHA-256 digest of a 256-bit secret, no tenant data.
CREATE TABLE "PasswordSetToken" (
    "id" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "tokenHash" TEXT NOT NULL,
    "expiresAt" TIMESTAMPTZ(6) NOT NULL,
    "usedAt" TIMESTAMPTZ(6),
    "createdAt" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "PasswordSetToken_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "PasswordSetToken_userId_idx" ON "PasswordSetToken"("userId");
ALTER TABLE "PasswordSetToken" ADD CONSTRAINT "PasswordSetToken_userId_fkey"
    FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
