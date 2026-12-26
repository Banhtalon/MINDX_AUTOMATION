import { GoogleFormWorkspace } from "@/components/google-form/GoogleFormWorkspace";

export const metadata = {
  title: "Nộp Google Form Hành Chính | MindX Automation Bot",
};

export default function GoogleFormPage() {
  return (
    <div className="w-full min-w-0 py-2">
      <GoogleFormWorkspace />
    </div>
  );
}
