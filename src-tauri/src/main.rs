// Pas de console noire derriere la fenetre en version publiee.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    launcher_lib::run()
}
