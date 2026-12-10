# The Trainer role lives in Studio, not the POS

POS roles map to Owner, Manager and Staff, and none of them maps to Trainer, so nobody could become one. We chose to have an Owner grant the Trainer role per person, per Store, inside Studio, rather than add a POS role or drop Trainer. That keeps the POS unchanged and keeps a real separation of duties: a Trainer's edits become Proposals, and only an Owner or Manager approves them. A Studio role grant layered on top of the POS role is deliberate. Don't "simplify" it into a POS role mapping.
