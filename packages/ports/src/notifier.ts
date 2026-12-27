export interface Notifier {
  send(alert: {
    title: string;
    message: string;
    priority: "low" | "default" | "high";
    tags?: string[];
  }): Promise<void>;
}
