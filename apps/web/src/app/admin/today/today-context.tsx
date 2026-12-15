'use client';

import { createContext, useContext } from 'react';

/** Quién lleva cada aviso y a quién se le puede encargar. */
export interface TodayAssignments {
  /** Clave `tipo:ref`. */
  byKey: Map<string, { superAdminId: string; name: string }>;
  people: { id: string; name: string }[];
}

export const TodayAssignContext = createContext<TodayAssignments>({
  byKey: new Map(),
  people: [],
});

export const useTodayAssignments = () => useContext(TodayAssignContext);
