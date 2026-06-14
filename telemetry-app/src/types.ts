// ── Type definitions for telemetry-app ──

export interface LogEntry {
  level: string;
  msg: string;
  traceId?: string;
  spanId?: string;
  [key: string]: unknown;
}

export interface HealthResponse {
  status: string;
  service: string;
  uptime: number;
  timestamp: string;
}

export interface User {
  id: number;
  name: string;
  email: string;
}

export interface UsersResponse {
  users: User[];
}

export interface UserByIdResponse {
  user: User;
}

export interface OrderItem {
  id: string;
  quantity: number;
  price: number;
}

export interface Order {
  orderId: string;
  items: number;
  total: number;
  status: string;
}

export interface OrderResponse {
  order: Order;
}

export interface ErrorResponse {
  error: string;
}

export interface SleepResponse {
  slept_ms: number;
}

export type SeverityLevel = 'debug' | 'info' | 'warn' | 'error' | 'fatal';
