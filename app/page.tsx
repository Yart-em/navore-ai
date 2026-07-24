export default function Home() {
  return (
    <main style={{ maxWidth: 720, margin: "80px auto", padding: "0 24px" }}>
      <h1 style={{ fontSize: 32, marginBottom: 8 }}>Navore AI</h1>
      <p style={{ color: "#555", lineHeight: 1.6 }}>
        Intelligent freight broker — Phase 1 scaffold. Every number shows its source,
        age, and confidence. Co-pilot, not oracle.
      </p>
      <ul style={{ color: "#777", lineHeight: 1.8, marginTop: 24 }}>
        <li>Zone 1–5 trust architecture: inbound → quarantined extraction → evidence core → agents → humans</li>
        <li>Next: evidence ledger schema (Supabase), Unipile ingestion, open-tonnage board</li>
      </ul>
    </main>
  );
}
