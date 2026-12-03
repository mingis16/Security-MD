import { Suspense } from "react";
import { SignInFlow } from "@/components/auth/sign-in-flow";

export const metadata = { title: "Platform sign in" };

export default function PlatformLoginPage() {
  return (
    <Suspense>
      <SignInFlow realm="platform" />
    </Suspense>
  );
}
