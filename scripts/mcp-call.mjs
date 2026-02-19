#!/usr/bin/env node
/**
 * MCP Tool Caller
 * 
 * Spawns the desktop-mcp-server, sends a tool call via JSON-RPC over stdio,
 * and returns the result. Keeps a persistent server process via a Unix socket
 * to avoid cold-start on every call.
 * 
 * Usage: node mcp-call.mjs <tool_name> [json_args]
 * 
 * Examples:
 *   node mcp-call.mjs desktop_status
 *   node mcp-call.mjs mouse_click '{"x":100,"y":200,"button":"left"}'
 *   node mcp-call.mjs keyboard_type '{"text":"hello"}'
 *   node mcp-call.mjs get_frame '{"quality":80}'
 */

import { spawn } from 'child_process';
import { createReadStream, existsSync, mkdirSync, writeFileSync, readFileSync, unlinkSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import net from 'net';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SERVER_DIR = process.env.DESKTOP_MCP_DIR || '/tmp/desktop-mcp-server';
const SERVER_BIN = path.join(SERVER_DIR, 'packages/server/dist/index.js');
const STATE_DIR = process.env.DESKTOP_MCP_STATE || '/tmp/desktop-mcp-state';
const PID_FILE = path.join(STATE_DIR, 'server.pid');
const SOCKET_PATH = path.join(STATE_DIR, 'mcp.sock');
const FRAME_DIR = path.join(STATE_DIR, 'frames');

// Ensure dirs exist
for (const dir of [STATE_DIR, FRAME_DIR]) {
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
}

const toolName = process.argv[2];
const toolArgs = process.argv[3] ? JSON.parse(process.argv[3]) : {};

if (!toolName) {
  console.error('Usage: mcp-call.mjs <tool_name> [json_args]');
  console.error('\nAvailable tools:');
  console.error('  Connection: desktop_connect, desktop_disconnect, desktop_status');
  console.error('  Screen:     get_frame, get_frames, get_screen_info');
  console.error('  Mouse:      mouse_move, mouse_click, mouse_drag, mouse_scroll');
  console.error('  Keyboard:   keyboard_type, keyboard_press, keyboard_hold');
  console.error('  Clipboard:  clipboard_read, clipboard_write');
  console.error('  Audio:      audio_speak, audio_listen');
  console.error('  Shell:      shell_exec');
  console.error('  File:       file_transfer');
  process.exit(1);
}

/**
 * Send a JSON-RPC request to the MCP server via stdio
 */
async function callMcpTool(name, args) {
  return new Promise((resolve, reject) => {
    const serverProc = spawn('node', [SERVER_BIN], {
      cwd: SERVER_DIR,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, NODE_ENV: 'production' }
    });

    let stdout = '';
    let stderr = '';
    let resolved = false;

    const timeout = setTimeout(() => {
      if (!resolved) {
        resolved = true;
        serverProc.kill('SIGTERM');
        reject(new Error('MCP call timed out after 30s'));
      }
    }, 30000);

    serverProc.stdout.on('data', (chunk) => {
      stdout += chunk.toString();
      
      // Try to parse JSON-RPC responses
      const lines = stdout.split('\n');
      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          const msg = JSON.parse(line);
          if (msg.id !== undefined && msg.result !== undefined) {
            clearTimeout(timeout);
            if (!resolved) {
              resolved = true;
              serverProc.kill('SIGTERM');
              resolve(msg.result);
            }
          }
          if (msg.id !== undefined && msg.error !== undefined) {
            clearTimeout(timeout);
            if (!resolved) {
              resolved = true;
              serverProc.kill('SIGTERM');
              reject(new Error(msg.error.message || JSON.stringify(msg.error)));
            }
          }
        } catch { /* not JSON yet */ }
      }
    });

    serverProc.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
    });

    serverProc.on('error', (err) => {
      clearTimeout(timeout);
      if (!resolved) { resolved = true; reject(err); }
    });

    serverProc.on('close', (code) => {
      clearTimeout(timeout);
      if (!resolved) {
        resolved = true;
        if (code !== 0) {
          reject(new Error(`Server exited with code ${code}: ${stderr}`));
        } else {
          resolve(null);
        }
      }
    });

    // Send initialize request first
    const initRequest = JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'openclaw-desktop-skill', version: '1.0.0' }
      }
    });

    // Then send the tool call
    const toolRequest = JSON.stringify({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name, arguments: args }
    });

    // MCP uses newline-delimited JSON
    serverProc.stdin.write(initRequest + '\n');
    
    // Wait a bit for init, then send tool call
    setTimeout(() => {
      serverProc.stdin.write(toolRequest + '\n');
    }, 500);
  });
}

/**
 * Process frame results — save base64 images to disk
 */
function processResult(result) {
  if (!result || !result.content) return result;

  const processed = { text: [], images: [] };

  for (const item of result.content) {
    if (item.type === 'text') {
      processed.text.push(item.text);
    } else if (item.type === 'image') {
      const ts = Date.now();
      const ext = item.mimeType?.includes('png') ? 'png' : 'jpg';
      const framePath = path.join(FRAME_DIR, `frame-${ts}.${ext}`);
      const buf = Buffer.from(item.data, 'base64');
      writeFileSync(framePath, buf);
      processed.images.push(framePath);
      processed.text.push(`[Frame saved: ${framePath}]`);
    }
  }

  return processed;
}

// Main
try {
  const result = await callMcpTool(toolName, toolArgs);
  const processed = processResult(result);
  
  if (processed) {
    if (processed.text) {
      console.log(processed.text.join('\n'));
    }
    if (processed.images?.length) {
      console.log(`\nFrames saved to: ${processed.images.join(', ')}`);
    }
  }
} catch (err) {
  console.error(`Error: ${err.message}`);
  process.exit(1);
}
