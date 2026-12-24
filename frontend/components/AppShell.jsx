"use client";

import { useEffect } from "react";
import { AnimatePresence, motion } from "framer-motion";
import { usePathname } from "next/navigation";
import Sidebar from "./Sidebar";
import BackendStatus from "./BackendStatus";
import { clearSaved, enableBackendWake } from "../lib/backendWake.mjs";

// At import time, so it is on before any page sends its first request. This runs on the
// landing page too, which gives the backend a head start.
enableBackendWake();

export default function AppShell({ children }) {
  const pathname = usePathname();
  useEffect(clearSaved, [pathname]);

  return (
    <>
      <Sidebar />
      {pathname !== "/" && pathname !== "/preview" && <BackendStatus />}
      <AnimatePresence mode="wait">
        <motion.div
          key={pathname || "initial"}
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.35 }}
        >
          {children}
        </motion.div>
      </AnimatePresence>
    </>
  );
}
