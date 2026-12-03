import { Suspense } from "react";
import { SignInFlow } from "@/components/auth/sign-in-flow";

export const metadata = { title: "Sign in" };

export default function LoginPage() {
  return (
    <Suspense>
      <SignInFlow realm="tenant" />
    </Suspense>
  );
}
