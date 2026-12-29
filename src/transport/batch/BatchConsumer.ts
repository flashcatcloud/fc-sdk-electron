import fs from 'node:fs/promises';
import path from 'node:path';
import { getUserAgent } from '../userAgent';

export interface ConsumerConfig {
  trackPath: string;
  intakeUrl: string;
  clientToken: string;
}

/**
 * Reads rotated `.log` batch files from disk, parses their newline-delimited JSON
 * content, and uploads the events to the FlashCat intake endpoint.
 * Successfully uploaded files are deleted from disk.
 */
export class BatchConsumer {
  private trackPath: string;
  private intakeUrl: string;
  private clientToken: string;
  private userAgent: string | undefined;

  constructor(config: ConsumerConfig) {
    this.trackPath = config.trackPath;
    this.intakeUrl = config.intakeUrl;
    this.clientToken = config.clientToken;
  }

  /** Uploads all pending `.log` files to the intake endpoint. */
  async upload() {
    if (!this.userAgent) {
      this.userAgent = getUserAgent();
    }

    const logFiles = await this.getLogFiles();

    for (const logFile of logFiles) {
      await this.uploadBatch(logFile);
    }
  }

  /** Returns sorted paths of all `.log` files in the track directory. */
  private async getLogFiles() {
    try {
      await fs.access(this.trackPath);
      const files = await fs.readdir(this.trackPath);
      return files
        .filter((file) => file.endsWith('.log'))
        .map((file) => path.join(this.trackPath, file))
        .sort();
    } catch {
      return [];
    }
  }

  /** Reads a batch file and returns its non-empty lines. */
  private async readBatchFile(filePath: string) {
    try {
      const content = await fs.readFile(filePath, 'utf8');
      return content.split('\n').filter((line) => line.trim().length > 0);
    } catch {
      return [];
    }
  }

  /** Parses a batch file's JSON lines and POSTs them to the intake. Deletes the file on success, or when it holds no event. */
  private async uploadBatch(filePath: string) {
    const lines = await this.readBatchFile(filePath);
    const events = lines
      .map((line) => {
        try {
          return JSON.parse(line) as unknown;
        } catch {
          return null;
        }
      })
      .filter((item) => item !== null);

    // Nothing to send: the file is empty, or none of its lines can be parsed. Sending an empty body
    // would be refused, and the file, kept for a retry, would be sent again on every upload cycle.
    if (events.length === 0) {
      try {
        await fs.unlink(filePath);
      } catch {
        // Ignore deletion errors for files with nothing to send
      }
      return true;
    }

    // FlashCat intake expects newline-delimited JSON (one event per line) with a
    // `text/plain` content type — NOT a JSON array. Sending `application/json` or a
    // JSON-array body is rejected with HTTP 400 by the intake.
    const body = events.map((event) => JSON.stringify(event)).join('\n');

    try {
      const response = await fetch(this.intakeUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'text/plain;charset=UTF-8',
          'DD-API-KEY': this.clientToken,
          'User-Agent': this.userAgent!,
        },
        body,
      });

      if (response.ok) {
        await fs.unlink(filePath);
        return true;
      }

      return false;
    } catch {
      return false;
    }
  }
}
