# The POS owns each Store's Business type

A Store's Business type decides which Template seeds its knowledge. A mismatch, such as a water-refilling Store answering from a restaurant catalog, teaches the agent wrong things. The POS store record is the only source of truth. Studio shows the Business type read-only, re-reads it on every sign-in, warns when it no longer matches the Store's Template, and lets the Owner decide whether to re-seed. Studio never edits it, and it never re-seeds on its own.
