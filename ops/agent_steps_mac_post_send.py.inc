    if not dry:
        from pathlib import Path
        from export_codex_session_steps import export_mac

        codex = export_mac(d, Path(INFINITARY).parent / 'crewmates', Path(mark).with_name('codex-steps.json'),
                           span=span, error_type=error_type, since=floor,
                           send_rows=lambda batch: send(batch, receipt=True))
        print(json.dumps({'codex_acknowledged': codex.acknowledged, 'codex_files_failed': codex.files_failed}))
