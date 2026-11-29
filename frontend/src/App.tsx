import { BrowserRouter, Navigate, Route, Routes } from "react-router";
import { ConsoleLayout } from "./layouts/ConsoleLayout";
import { LiveSessionProvider } from "./live/session";
import { Integrations } from "./pages/Integrations";
import { Landing } from "./pages/Landing";
import { Live } from "./pages/Live";

export function App() {
  return (
    <LiveSessionProvider>
      <BrowserRouter>
        <Routes>
          <Route path="/" element={<Landing />} />
          <Route path="/console" element={<ConsoleLayout />}>
            <Route index element={<Live />} />
            <Route path="integrations" element={<Integrations />} />
            <Route path="*" element={<Navigate to="/console" replace />} />
          </Route>
          <Route path="*" element={<Navigate to="/" replace />} />
        </Routes>
      </BrowserRouter>
    </LiveSessionProvider>
  );
}
