import { BrowserRouter, Navigate, Route, Routes } from "react-router";
import { ConsoleLayout } from "./layouts/ConsoleLayout";
import { LiveSessionProvider } from "./live/session";
import { Activity } from "./pages/Activity";
import { Approvals } from "./pages/Approvals";
import { Demo } from "./pages/Demo";
import { Events } from "./pages/Events";
import { Integrations } from "./pages/Integrations";
import { Landing } from "./pages/Landing";
import { Live } from "./pages/Live";
import { Overview } from "./pages/Overview";
import { Policy } from "./pages/Policy";
import { StoreProvider } from "./state/store";

export function App() {
  return (
    <LiveSessionProvider>
      <BrowserRouter>
        <Routes>
          <Route path="/" element={<Landing />} />
          <Route path="/console" element={<ConsoleLayout />}>
            <Route index element={<Overview />} />
            <Route path="policy" element={<Policy />} />
            <Route path="approvals" element={<Approvals />} />
            <Route path="activity" element={<Activity />} />
            <Route path="events" element={<Events />} />
            <Route path="setup" element={<Live />} />
            {/* The simulator keeps its own in-browser store: scripted attacks, never real funds. */}
            <Route
              path="demo"
              element={
                <StoreProvider>
                  <Demo />
                </StoreProvider>
              }
            />
            <Route path="integrations" element={<Integrations />} />
            <Route path="live" element={<Navigate to="/console/setup" replace />} />
            <Route path="*" element={<Navigate to="/console" replace />} />
          </Route>
          <Route path="*" element={<Navigate to="/" replace />} />
        </Routes>
      </BrowserRouter>
    </LiveSessionProvider>
  );
}
