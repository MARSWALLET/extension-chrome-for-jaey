import { hashPassword } from "../auth/password.js";

async function main() {
  const password = process.argv[2];
  if (!password) {
    console.error("Usage: pnpm hash-password \"your-password\"");
    process.exit(1);
  }
  const hash = await hashPassword(password);
  console.log(hash);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
