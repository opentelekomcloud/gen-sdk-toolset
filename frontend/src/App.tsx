import { Navigate, Route, Routes } from "react-router";
import "./App.css";
import { useI18n } from "./shared/i18n";
import { Header } from "./components/Header";
import { TabBar } from "./components/TabBar";
import { AttentionBand } from "./features/scan/components/AttentionBand";
import { RegistryPage } from "./features/scan/pages/RegistryPage";
import { ServicePage } from "./features/scan/pages/ServicePage";
import { FailedOperationEdits } from "./features/generation/components/FailedOperationEdits";
import { GenerationListPage } from "./features/generation/pages/GenerationListPage";
import { GenerationServicePage } from "./features/generation/pages/GenerationServicePage";
import { GenerationLayoutPage } from "./features/generation/pages/GenerationLayoutPage";
import { GenerationSpecPage } from "./features/generation/pages/GenerationSpecPage";
import { GenerationResultPage } from "./features/generation/pages/GenerationResultPage";
import { SettingsPage } from "./features/generation/pages/SettingsPage";

function NotFound() {
  const { t } = useI18n();
  return <div className="px-6 py-16 text-center text-sm text-gray-400">{t("app.notFound")}</div>;
}

/** Shell order is deliberate: header → attention band (app-level) → tabs → content; failed edits lie over it. */
function App() {
  return (
    <div className="min-h-screen">
      <Header />
      <AttentionBand />
      <TabBar />
      <Routes>
        <Route path="/" element={<Navigate to="/scan" replace />} />
        <Route path="/scan" element={<RegistryPage />} />
        <Route path="/scan/services/:name" element={<ServicePage />} />
        <Route path="/generation" element={<GenerationListPage />} />
        <Route path="/generation/:name" element={<GenerationServicePage />} />
        <Route path="/generation/:name/layout" element={<GenerationLayoutPage />} />
        <Route path="/generation/:name/spec/:version/:resource" element={<GenerationSpecPage />} />
        <Route path="/generation/:name/result/:version/:resource" element={<GenerationResultPage />} />
        <Route path="/settings" element={<SettingsPage />} />
        <Route path="*" element={<NotFound />} />
      </Routes>
      <FailedOperationEdits />
    </div>
  );
}

export default App;
