import { BrowserRouter, Navigate, Route, Routes } from "react-router";
import { ConsoleLayout } from "./layouts/ConsoleLayout";
import { Activity } from "./pages/Activity";
import { Approvals } from "./pages/Approvals";
import { Demo } from "./pages/Demo";
import { Events } from "./pages/Events";
import { Integrations } from "./pages/Integrations";
import { Landing } from "./pages/Landing";
import { Live } from "./pages/Live";
import { LiveSessionProvider } from "./live/session";
import { Overview } from "./pages/Overview";
import { Policy } from "./pages/Policy";
import { StoreProvider } from "./state/store";

export function App() {
  return (
    <StoreProvider>
      <LiveSessionProvider>
      <BrowserRouter>
        <Routes>
          <Route path="/" element={<Landing />} />
          <Route path="/console" element={<ConsoleLayout />}>
            <Route index element={<Overview />} />
            <Route path="demo" element={<Demo />} />
            <Route path="live" element={<Live />} />
            <Route path="policy" element={<Policy />} />
            <Route path="approvals" element={<Approvals />} />
            <Route path="activity" element={<Activity />} />
            <Route path="events" element={<Events />} />
            <Route path="integrations" element={<Integrations />} />
          </Route>
          <Route path="*" element={<Navigate to="/" replace />} />
        </Routes>
      </BrowserRouter>
      </LiveSessionProvider>
    </StoreProvider>
  );
}
