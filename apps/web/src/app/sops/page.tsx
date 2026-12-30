import type { Metadata } from "next";
import { SopsView } from "@/components/sops/sops-view";

export const metadata: Metadata = {
  title: "SOP library",
};

export default function SopsPage() {
  return <SopsView />;
}
