import { lazy, Suspense, useEffect, useState } from "react";
import { Link, Route, Routes, useLocation } from "react-router-dom";
import { SIGNED_OUT_EVENT } from "./api.js";
import { ChatsList } from "./components/chat/ChatsList.js";
import { GitHubPage } from "./components/github/GitHubPage.js";
import { JobsList } from "./components/jobs/JobsList.js";
import { KBList } from "./components/kb/KBList.js";
import { NavTab } from "./components/shared/NavTab.js";
import { TokenSetup } from "./components/TokenSetup.js";
import { WorkersList } from "./components/workers/WorkersList.js";
import { AppDataProvider } from "./stores/AppDataContext.js";
import { css } from "./styles/theme.js";

// Pages load when first opened; the list views below are always mounted.
const WorkerDetail = lazy(() =>
  import("./components/workers/WorkerDetail.js").then((m) => ({ default: m.WorkerDetail })),
);
const ChatDetail = lazy(() =>
  import("./components/chat/ChatDetail.js").then((m) => ({ default: m.ChatDetail })),
);
const KBDetail = lazy(() =>
  import("./components/kb/KBDetail.js").then((m) => ({ default: m.KBDetail })),
);
const ResearchPage = lazy(() =>
  import("./components/research/ResearchPage.js").then((m) => ({ default: m.ResearchPage })),
);
const MemoryPage = lazy(() =>
  import("./components/memory/MemoryPage.js").then((m) => ({ default: m.MemoryPage })),
);
const RoutingConfigEditor = lazy(() =>
  import("./components/routing/RoutingConfigEditor.js").then((m) => ({
    default: m.RoutingConfigEditor,
  })),
);
const ModelsPage = lazy(() =>
  import("./components/models/ModelsPage.js").then((m) => ({ default: m.ModelsPage })),
);
const CreateJobForm = lazy(() =>
  import("./components/CreateJobForm.js").then((m) => ({ default: m.CreateJobForm })),
);
const JobDetail = lazy(() =>
  import("./components/jobs/JobDetail.js").then((m) => ({ default: m.JobDetail })),
);

function AppShell() {
  const location = useLocation();
  const path = location.pathname;
  const isChatsTab = path === "/chats" || path.startsWith("/chats/");
  const showChatsList = path === "/chats";
  const showJobsList = path === "/";
  const isGitHubTab = path === "/github" || path.startsWith("/github");
  const showGitHubPage = path === "/github";
  const isWorkersTab = path === "/workers" || path.startsWith("/workers/");
  const showWorkersList = path === "/workers";
  const isJobsTab = path === "/" || path.startsWith("/jobs");
  const isKnowledgeTab = path === "/knowledge" || path.startsWith("/knowledge/");
  const showKnowledgeList = path === "/knowledge";
  const isResearchTab = path === "/research";
  const isMemoryTab = path === "/memory";
  const isRoutingTab = path === "/routing";
  const isModelsTab = path === "/models";

  return (
    <div style={css.container}>
      <div style={css.header}>
        <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
          <Link to="/" style={{ textDecoration: "none" }}>
            <span style={css.title}>Son of Steve</span>
          </Link>
          <div style={{ display: "flex", gap: 0, marginLeft: 16 }}>
            <NavTab to="/chats" label="Chats" active={isChatsTab} />
            <NavTab to="/" label="Jobs" active={isJobsTab} />
            <NavTab to="/github" label="Git" active={isGitHubTab} />
            <NavTab to="/workers" label="Workers" active={isWorkersTab} />
            <NavTab to="/knowledge" label="Knowledge" active={isKnowledgeTab} />
            <NavTab to="/research" label="Research" active={isResearchTab} />
            <NavTab to="/memory" label="Memory" active={isMemoryTab} />
            <NavTab to="/routing" label="Routing" active={isRoutingTab} />
            <NavTab to="/models" label="Models" active={isModelsTab} />
          </div>
        </div>
        <div style={css.nav}>
          <button
            type="button"
            style={css.btn}
            onClick={() => {
              localStorage.removeItem("sos_token");
              window.location.reload();
            }}
          >
            Logout
          </button>
        </div>
      </div>

      {/* Always-mounted list views — hidden when not active to preserve state */}
      <div style={{ display: showChatsList ? "block" : "none" }}>
        <ChatsList />
      </div>
      <div style={{ display: showJobsList ? "block" : "none" }}>
        <JobsList />
      </div>
      <div style={{ display: showGitHubPage ? "block" : "none" }}>
        <GitHubPage />
      </div>
      <div style={{ display: showWorkersList ? "block" : "none" }}>
        <WorkersList />
      </div>
      <div style={{ display: showKnowledgeList ? "block" : "none" }}>
        <KBList />
      </div>

      {/* Sub-pages rendered via Routes */}
      <Suspense fallback={<div style={{ color: "var(--fg2)", padding: 20 }}>Loading...</div>}>
        <Routes>
          <Route path="/workers/:id" element={<WorkerDetail />} />
          <Route path="/chats/:id" element={<ChatDetail />} />
          <Route path="/knowledge/:id" element={<KBDetail />} />
          <Route path="/research" element={<ResearchPage />} />
          <Route path="/memory" element={<MemoryPage />} />
          <Route path="/routing" element={<RoutingConfigEditor />} />
          <Route path="/models" element={<ModelsPage />} />
          <Route path="/jobs/new" element={<CreateJobForm />} />
          <Route path="/jobs/:taskId" element={<JobDetail />} />
          <Route path="*" element={null} />
        </Routes>
      </Suspense>
    </div>
  );
}

export function App() {
  const [authed, setAuthed] = useState(() => !!localStorage.getItem("sos_token"));
  const [rejected, setRejected] = useState(false);

  useEffect(() => {
    const onSignedOut = () => {
      setRejected(true);
      setAuthed(false);
    };
    window.addEventListener(SIGNED_OUT_EVENT, onSignedOut);
    return () => window.removeEventListener(SIGNED_OUT_EVENT, onSignedOut);
  }, []);

  if (!authed) {
    return <TokenSetup rejected={rejected} onSet={() => setAuthed(true)} />;
  }

  return (
    <AppDataProvider>
      <AppShell />
    </AppDataProvider>
  );
}
