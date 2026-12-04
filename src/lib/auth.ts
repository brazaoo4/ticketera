import { createInitialAdmin } from "@/lib/initial-admin";
import { resolveSessionIdentity } from "@/lib/auth-identity";
import { getAuthSecret } from "@/lib/auth-secret";
import NextAuth, { type NextAuthConfig } from "next-auth";
import Credentials from "next-auth/providers/credentials";
import bcrypt from "bcryptjs";
import { prisma } from "@/lib/db";
import { authConfig } from "@/lib/auth.config";
import {
  isLoginRateLimited,
  recordFailedLogin,
  clearLoginRateLimit,
} from "@/lib/rate-limit";

export interface AuthenticatedUser {
  id: string;
  username: string;
  role: "ADMIN" | "USER";
  enabled: boolean;
}

const authOptions: NextAuthConfig = {
  ...authConfig,
  callbacks: {
    ...authConfig.callbacks,
    async session({ session, token }) {
      const dbUser = await resolveSessionIdentity(token?.id);
      if (!dbUser?.enabled) {
        // Clear identity so all consumers, including direct page reads, fail closed.
        session.user = undefined as unknown as typeof session.user;
        return session;
      }
      session.user.id = dbUser.id;
      session.user.username = dbUser.username;
      session.user.role = dbUser.role;
      return session;
    },
  },
  providers: [
    Credentials({
      name: "Credentials",
      credentials: {
        username: { label: "Username", type: "text" },
        password: { label: "Password", type: "password" },
      },
      async authorize(credentials: Partial<Record<"username" | "password", unknown>>) {
        if (!credentials?.username || !credentials?.password) {
          return null;
        }

        const username = String(credentials.username).trim();
        const password = String(credentials.password);

        // Brute-force rate limiting: 10 failed attempts per 15 minutes per username
        if (await isLoginRateLimited(username)) {
          throw new Error("TOO_MANY_ATTEMPTS");
        }

        try {
          let user = await prisma.user.findUnique({
            where: { username },
          });

          // Configured bootstrap credentials reserve setup for the server startup path.
          if (!user && !process.env.INITIAL_ADMIN_PASSWORD) {
            user = await createInitialAdmin(username, password);
            // A concurrent first login may have created this same username.
            if (!user) user = await prisma.user.findUnique({ where: { username } });
          }

          if (!user) {
            await recordFailedLogin(username);
            return null;
          }

          if (!user.enabled) {
            throw new Error("ACCOUNT_DISABLED");
          }

          const isValid = await bcrypt.compare(password, user.password);
          if (!isValid) {
            await recordFailedLogin(username);
            return null;
          }

          // Successful authentication: clear failure count
          await clearLoginRateLimit(username);

          return {
            id: user.id,
            name: user.username,
            username: user.username,
            role: user.role,
          };
        } catch (error) {
          if (
            error instanceof Error &&
            (error.message === "ACCOUNT_DISABLED" ||
              error.message === "TOO_MANY_ATTEMPTS" ||
              error.message === "INVALID_CREDENTIALS_POLICY")
          ) {
            throw error;
          }
          console.error("Auth authorize error:", error);
          return null;
        }
      },
    }),
  ],
};

// Next.js loads route modules during builds. Validate the runtime secret when Auth.js needs it.
export const { handlers, auth, signIn, signOut } = NextAuth(() => ({
  ...authOptions,
  secret: getAuthSecret(),
}));

/**
 * Validates the current session AND verifies against PostgreSQL that the user still exists and is enabled.
 * Used across Server Actions and API endpoints for immediate session revocation when a user is disabled or deleted.
 */
export async function requireAuthUser(): Promise<AuthenticatedUser> {
  const session = await auth();
  if (!session?.user) {
    throw new Error("Unauthorized");
  }

  const user = await resolveSessionIdentity(session.user.id);

  if (!user || !user.enabled) {
    throw new Error("Unauthorized");
  }

  return {
    id: user.id,
    username: user.username,
    role: user.role as "ADMIN" | "USER",
    enabled: user.enabled,
  };
}

/**
 * Validates that the active session belongs to an enabled user with role === 'ADMIN'.
 */
export async function requireAdminUser(): Promise<AuthenticatedUser> {
  const user = await requireAuthUser();
  if (user.role !== "ADMIN") {
    throw new Error("Forbidden: Administrator privileges required");
  }
  return user;
}
