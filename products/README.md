# products/

Isolated product planes (Sprint 5+): `product-starter`, `suntek-hrs` (`hrs_db`), `healthos` (`opr_db`). A product never imports another product; it talks to the Umbrella only through versioned HTTP (mTLS + signed assertions) and event streams.
