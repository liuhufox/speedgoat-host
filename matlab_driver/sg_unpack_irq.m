function [packet,frames,slot,header,time_s]=sg_unpack_irq(blocks)
% Keep both physical slots and their header. Do not interpolate missing frames.
time_s=blocks{1}.data(:,end);
packet=zeros(numel(time_s),79);
seen=false(1,79);
for i=1:numel(blocks)
    b=blocks{i};
    assert(isequal(time_s,b.data(:,end)),'IRQ scope time mismatch');
    for j=1:size(b.data,2)-1
        suffix=regexp(b.signalNames{j},'/s(\d+)$','tokens','once');
        assert(~isempty(suffix),'IRQ signal missing element index');
        k=str2double(suffix{1});
        assert(k>=1&&k<=79&&~seen(k),'Unexpected IRQ element');
        packet(:,k)=b.data(:,j);
        seen(k)=true;
    end
end
assert(all(seen),'Incomplete IRQ packet');
header=packet(:,1:13);
frames=reshape(packet(:,14:79).',33,[]).';
slot=repmat([1;2],size(packet,1),1);
end
