function [packet, frames, slot, header, time_s] = sg_unpack_irq(blocks)
% Keep both physical slots and their header. Supports width 71 (std 29-wide) & 79 (ft 33-wide).
time_s = blocks{1}.data(:, end);
maxIdx = 0;
for i = 1:numel(blocks)
    b = blocks{i};
    for j = 1:size(b.data, 2) - 1
        suffix = regexp(b.signalNames{j}, '/s(\d+)$', 'tokens', 'once');
        assert(~isempty(suffix), 'IRQ signal missing element index');
        maxIdx = max(maxIdx, str2double(suffix{1}));
    end
end
assert(ismember(maxIdx, [71, 79]), 'Unexpected IRQ packet width');
width = maxIdx;
frameWidth = (width - 13) / 2;
packet = zeros(numel(time_s), width);
seen = false(1, width);
for i = 1:numel(blocks)
    b = blocks{i};
    assert(isequal(time_s, b.data(:, end)), 'IRQ scope time mismatch');
    for j = 1:size(b.data, 2) - 1
        suffix = regexp(b.signalNames{j}, '/s(\d+)$', 'tokens', 'once');
        k = str2double(suffix{1});
        assert(k >= 1 && k <= width && ~seen(k), 'Unexpected IRQ element');
        packet(:, k) = b.data(:, j);
        seen(k) = true;
    end
end
assert(all(seen), 'Incomplete IRQ packet');
header = packet(:, 1:13);
frames = reshape(packet(:, 14:width).', frameWidth, []).';
slot = repmat([1; 2], size(packet, 1), 1);
end
