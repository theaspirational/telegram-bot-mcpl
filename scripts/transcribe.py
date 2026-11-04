#!/usr/bin/env python3
"""Usage: whisper-venv/bin/python transcribe.py audio.ogg; transcript on stdout."""
import os
import sys
from faster_whisper import WhisperModel

model = WhisperModel(os.environ.get('TELEGRAM_WHISPER_MODEL', 'small'), device='cpu', compute_type='int8')
segments, _ = model.transcribe(sys.argv[1], beam_size=1, vad_filter=True)
print(' '.join(segment.text.strip() for segment in segments).strip())
