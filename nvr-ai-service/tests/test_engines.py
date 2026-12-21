"""Which engines are planned, in what order, and when an RF-DETR fp16 engine may be used (the parity gate)."""
import json

from conftest import make_config
from nvr_ai import gate
from nvr_ai.engines import Engines, planned_keys


def test_the_default_detector_comes_first_then_faces_then_its_batches():
    keys = planned_keys(make_config_plain())
    assert keys[:3] == [('rfdetr', 640, 1), ('yunet', 640, 1), ('sface', 112, 1)]
    assert keys[3:6] == [('rfdetr', 640, 8), ('rfdetr', 640, 4), ('rfdetr', 640, 2)]
    assert keys[6:7] == [('rfdetr', 960, 1)]
    assert keys[7:] == [('dfine', 640, 1), ('dfine', 640, 4), ('dfine', 320, 1), ('dfine', 320, 4)]


def test_dfine_first_when_it_is_the_default():
    keys = planned_keys(make_config_plain(detectors=('dfine', 'rfdetr')))
    assert keys[:3] == [('dfine', 640, 1), ('yunet', 640, 1), ('sface', 112, 1)]


def make_config_plain(**over):
    from pathlib import Path
    return make_config(Path('unused'), **over)


def fake_engine(engines, key, content=b'engine bytes'):
    d = engines.engine_dir(key, 'fp16')
    d.mkdir(parents=True)
    (d / 'TensorrtExecutionProvider_TRTKernel_graph_x_sm89.engine').write_bytes(content)
    return d


def facts(mean_iou=0.987, ap50=(0.831, 0.832), recall=(0.75, 0.75), fp=(0.10, 0.10)):
    """Measured numbers as eval/gate_fp16.py records them (the same at every lab score)."""
    at = {'ref': {'recall': recall[0], 'fp_share': fp[0]}, 'fp16': {'recall': recall[1], 'fp_share': fp[1]}}
    return {'mean_iou': mean_iou, 'ap50_ref': ap50[0], 'ap50_fp16': ap50[1],
            'operating': {str(s): at for s in gate.OPERATING_SCORES}}


def test_fp16_only_after_that_very_engine_passed_the_gate(tmp_path):
    engines = Engines(make_config(tmp_path), factory=lambda *a: None, verify_models=False)
    key = ('rfdetr', 640, 1)
    assert engines.choose_precision(key)[0] == 'fp32'                       # nothing checked yet
    d = fake_engine(engines, key)
    assert engines.choose_precision(key) == ('fp32', 'fp16 not checked (run eval/gate_fp16.py)')
    v = gate.write_verdict(d, facts())
    assert v['passed'] and engines.choose_precision(key)[0] == 'fp16'
    (d / 'TensorrtExecutionProvider_TRTKernel_graph_x_sm89.engine').write_bytes(b'rebuilt')
    assert engines.choose_precision(key)[0] == 'fp32'                       # rebuilt after its check
    assert engines.choose_precision(('dfine', 640, 1))[0] == 'fp32'         # D-FINE is never fp16


def test_a_failed_check_keeps_fp32(tmp_path):
    engines = Engines(make_config(tmp_path), factory=lambda *a: None, verify_models=False)
    key = ('rfdetr', 960, 1)
    d = fake_engine(engines, key)
    assert not gate.write_verdict(d, facts(recall=(0.75, 0.74)))['passed']
    precision, note = engines.choose_precision(key)
    assert precision == 'fp32' and 'failed the parity check' in note and 'recall' in note


def test_the_rule_approved_on_2026_12_21():
    assert gate.RULE['approved'] == 'user, 2026-12-21' and gate.OPERATING_SCORES == (0.45, 0.5)
    assert gate.judge(facts())[0]                                           # the measured RF-DETR fp16 case
    assert gate.judge(facts(mean_iou=0.98, ap50=(0.831, 0.826), recall=(0.75, 0.745), fp=(0.1, 0.105)))[0]
    assert gate.judge(facts(mean_iou=0.979))[1] == ['mean IoU 0.979 < 0.98']
    assert 'AP50' in gate.judge(facts(ap50=(0.831, 0.825)))[1][0]          # AP50 down 0.6 point
    assert not gate.judge(facts(recall=(0.75, 0.744)))[0]                   # fewer people found
    assert not gate.judge(facts(fp=(0.10, 0.106)))[0]                       # more false alarms
    missing = facts()
    del missing['operating']
    assert gate.judge(missing)[1] == ['not measured at score 0.45', 'not measured at score 0.5']


def test_a_verdict_under_an_older_rule_no_longer_counts(tmp_path):
    engines = Engines(make_config(tmp_path), factory=lambda *a: None, verify_models=False)
    key = ('rfdetr', 640, 2)
    d = fake_engine(engines, key)
    v = gate.write_verdict(d, facts())
    (d / gate.VERDICT).write_text(json.dumps({**v, 'rule': {'min_mean_iou': 0.99}}), encoding='utf-8')
    assert engines.choose_precision(key) == ('fp32', 'fp16 checked under an older rule (run eval/gate_fp16.py again)')


def test_precision_can_be_forced(tmp_path):
    e32 = Engines(make_config(tmp_path, rfdetr_precision='fp32'), factory=lambda *a: None, verify_models=False)
    e16 = Engines(make_config(tmp_path, rfdetr_precision='fp16'), factory=lambda *a: None, verify_models=False)
    ecpu = Engines(make_config(tmp_path, rfdetr_precision='fp16', provider='cpu'), factory=lambda *a: None, verify_models=False)
    key = ('rfdetr', 640, 4)
    assert e32.choose_precision(key)[0] == 'fp32'
    assert e16.choose_precision(key)[0] == 'fp16'
    assert ecpu.choose_precision(key)[0] == 'fp32'


def test_engine_batches_fit_with_padding(tmp_path):
    engines = Engines(make_config(tmp_path, dfine_batches=(1, 4)), factory=lambda *a: None, verify_models=False)
    for slot in engines.slots.values():
        slot.state = 'ready'
    assert [engines.fit('rfdetr', 640, n) for n in (1, 2, 3, 5, 8, 9)] == [1, 2, 4, 8, 8, None]
    assert engines.fit('dfine', 320, 2) == 4
    assert engines.limits()['rfdetr'] == {640: 8, 960: 1}
    engines.slots[('rfdetr', 640, 4)].state = 'building'
    assert engines.fit('rfdetr', 640, 3) == 8
    assert engines.fit('rfdetr', 640, 3, ready_only=False) == 4
    assert json.dumps(engines.status()['rfdetr_640x1']['precision']) == '"fp32"'
