#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    // started by an MCP client (Claude Desktop): passes its messages to the running app, shows no window
    if std::env::args().skip(1).any(|a| a == "--mcp") {
        std::process::exit(nekovideo_lib::mcp_stdio());
    }
    nekovideo_lib::run()
}
